// tests/e2e/memorygraph/77-extract-continuation.e2e.js
//
// #77 — Multi-turn extraction continuation & configurable continuation budget.
//
// End-to-end Playwright coverage over browser -> server -> dispatch -> mock LLM:
//
//   1. Multi-turn continuation (default `extractMaxContinuations = 3`) succeeds
//      with zero retry/error toasts when the model splits node creation across
//      follow-up rounds before calling `luker_rpg_extract_done`.
//      - Active plugin-lane regex (`pluginLanes: ['request']`) runs on chat
//        floors in `<dialogue_batch>`, while the replayed `role: 'assistant'`
//        CoT/tool turn keeps verbatim `{{user}}` macros and `<thought>` tags
//        (`substituteMacros: false`, `applyPluginRegex: false`), pairs each
//        call with a `role: 'tool'` confirmation, and strips all internal flags
//        (`substituteMacros`, `applyPluginRegex`, `sourceFloorIndex`) before the
//        wire.
//      - Persisted graph store commits both nodes and their cross-round edge.
//
//   2. Setting `extractMaxContinuations = 0` via the real Settings UI (Technical
//      section) disables continuation:
//      - Verifies the `?` help button beside `extractMaxContinuations` and the
//        live technical behavioral summary token showing `0`.
//      - When Round 1 omits `luker_rpg_extract_done`, extraction immediately
//        falls back to a fresh retry (retry reminder present, no `role: 'tool'`
//        replay from Round 1, 1 retry toast) rather than continuing.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { disableTagImportPopup, writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    closeExtensionsDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { fillMgGraph, setMgSettings } from '../_lib/ui-mg-varops.js';
import {
    EXTRACT_EVENT_TOOL,
    chatCompletionRecords,
    readMemoryGraphState,
} from './_runner-helpers.js';

const SETUP_TURN = 'The reef line shifted overnight; the third buoy drags its mooring.';
const SETUP_REPLY = '<thought>Checking tide tables before answering.</thought> *Ash folds the chart and studies the buoy line.* "Then we move before the turn of the tide."';
const ROUND1_COT = '<thought>Step 1 for {{user}}: create character first, then event, then done.</thought>';
const CREATE_CHAR_TOOL = 'luker_rpg_extract_character_sheet_create';
const DONE_TOOL = 'luker_rpg_extract_done';
const EVENT_SUMMARY = '时间：潮汐前\n地点：礁线\n\nAsh studied the drifted buoy line.';
const EVENT_SUMMARY_STORED = EVENT_SUMMARY.replace(/\s+/g, ' ').trim();
const ROUND1_RETRY_SUMMARY = '时间：潮汐前；未完成的第一轮摘要。';
const ROUND2_RETRY_SUMMARY = '时间：潮汐前；禁用续轮后重试完成的摘要。';
const RETRY_TOAST_RE = /retrying|正在重试|正在重試/;

function extractionRecords(mock, fromIndex = 0) {
    return chatCompletionRecords(mock, fromIndex).filter((r) => {
        const tools = Array.isArray(r.body?.tools) ? r.body.tools : [];
        return tools.some((t) => t?.function?.name === DONE_TOOL);
    });
}

async function installToastObserver(page) {
    await page.evaluate(() => {
        window.__toastCaptures = [];
        const seen = new Set();
        const scan = () => {
            for (const msgEl of document.querySelectorAll('.toast-message')) {
                const text = String(msgEl.textContent || '').trim();
                const isError = Boolean(msgEl.closest('.toast')?.classList.contains('toast-error'));
                const key = `${isError ? 'err' : 'info'}:${text}`;
                if (text && !seen.has(key)) {
                    seen.add(key);
                    window.__toastCaptures.push({ text, isError });
                }
            }
        };
        scan();
        new MutationObserver(scan).observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['class'],
        });
    });
}

async function createPluginRequestThoughtStripperViaUI(page) {
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'regex_container');
    await page.locator('#open_regex_editor').click();
    const popup = page.locator('.popup:visible').last();
    await popup.waitFor({ state: 'visible', timeout: 10_000 });

    await popup.locator('input.regex_script_name').fill('Strip thought tags in plugin requests');
    await popup.locator('input.find_regex').fill('/<thought>[\\s\\S]*?<\\/thought>/g');
    await popup.locator('textarea.regex_replace_string').fill('[THOUGHT_STRIPPED]');

    const check = async (selector, want) => {
        const cb = popup.locator(selector);
        await cb.waitFor({ state: 'visible', timeout: 5_000 });
        const cur = await cb.isChecked();
        if (want && !cur) await cb.check();
        if (!want && cur) await cb.uncheck();
    };
    await check('input[name="replace_position"][value="1"]', true);
    await check('input[name="replace_position"][value="2"]', true);
    await check('input[name="only_format_display"]', false);
    await check('input[name="only_format_prompt"]', false);
    await check('input[name="plugin_request"]', true);
    await check('input[name="plugin_reply"]', false);

    await popup.locator('.popup-button-ok').first().click();
    await popup.waitFor({ state: 'detached', timeout: 10_000 });
    await closeExtensionsDrawer(page);
}

function inspectWireMessages(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const leakedFlags = [];
    for (const msg of list) {
        for (const key of ['substituteMacros', 'applyPluginRegex', 'sourceFloorIndex']) {
            if (Object.prototype.hasOwnProperty.call(msg || {}, key)) {
                leakedFlags.push({ role: msg.role, key });
            }
        }
    }
    const replayedAssistant = list.find((m) =>
        m?.role === 'assistant'
        && Array.isArray(m.tool_calls)
        && m.tool_calls.some((tc) => tc?.function?.name === CREATE_CHAR_TOOL),
    ) || null;
    const charToolCallId = replayedAssistant?.tool_calls?.find((tc) => tc?.function?.name === CREATE_CHAR_TOOL)?.id || '';
    const pairedToolMsg = list.find((m) =>
        m?.role === 'tool'
        && charToolCallId
        && m.tool_call_id === charToolCallId,
    ) || null;
    const hasCookedChatThought = list.some((m) =>
        m?.role === 'assistant'
        && typeof m.content === 'string'
        && m.content.includes('[THOUGHT_STRIPPED]')
        && m.content.includes('Ash folds the chart'),
    );
    return {
        leakedFlags,
        replayedAssistantContent: replayedAssistant ? String(replayedAssistant.content ?? '') : null,
        pairedToolContent: pairedToolMsg ? String(pairedToolMsg.content ?? '') : null,
        hasCookedChatThought,
    };
}

test.describe('#77 — multi-turn extraction continuation preserves replay messages and commits graph', () => {
    let server, mock;
    let roundObservations = [];

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        mock = await startMockLLM({ scriptedReplies: [SETUP_REPLY] });
        server = await startServer({ scope, batchKey: 'memorygraph', scenarioId: 'extract-continuation' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        writeEmbeddedCharacter({ dataRoot: server.dataRoot });

        let extractRound = 0;
        mock.scriptCompletion((req) => {
            const names = req.toolNames || [];
            if (!names.includes(EXTRACT_EVENT_TOOL)) {
                return null;
            }
            extractRound += 1;
            const wire = inspectWireMessages(req.body?.messages);
            if (extractRound === 1) {
                roundObservations.push({ round: 1, ...wire });
                return {
                    text: ROUND1_COT,
                    toolCalls: [{
                        name: CREATE_CHAR_TOOL,
                        arguments: { ref: 'c1', title: 'Ash', identity: 'Harbor cartographer' },
                    }],
                };
            }
            if (extractRound === 2) {
                roundObservations.push({ round: 2, ...wire });
                return {
                    toolCalls: [{
                        name: EXTRACT_EVENT_TOOL,
                        arguments: {
                            summary: EVENT_SUMMARY,
                            links: [{ target_ref: 'c1', relation: 'mentions', direction: 'outgoing' }],
                        },
                    }],
                };
            }
            roundObservations.push({ round: extractRound, ...wire });
            return {
                toolCalls: [{ name: DONE_TOOL, arguments: {} }],
            };
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
    });

    test.setTimeout(180_000);

    test('multi-turn continuation succeeds without retry toast and preserves CoT + tool results untouched on the wire', async ({ page }) => {
        roundObservations = [];
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

        await createPluginRequestThoughtStripperViaUI(page);

        // One real RP turn while MG is off.
        await sendMessageAndAwaitReply(page, SETUP_TURN);

        await installToastObserver(page);

        await setMgSettings(page, {
            enabled: true,
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            extractConcurrent: false,
        });

        await fillMgGraph(page, { closeAfter: true });

        await expect.poll(() => extractionRecords(mock).length, {
            timeout: 120_000,
            intervals: [200, 300, 500, 1000],
        }).toBe(3);

        await expect.poll(async () => {
            const state = await readMemoryGraphState(page);
            return state.nodes.some((n) => n.type === 'character_sheet' && n.title === 'Ash')
                && state.nodes.some((n) => n.type === 'event' && n.fields?.summary === EVENT_SUMMARY_STORED);
        }, {
            timeout: 120_000,
            intervals: [200, 300, 500, 1000],
        }).toBe(true);

        // Round 1, 2, 3 wire checks.
        expect(roundObservations).toHaveLength(3);
        for (const obs of roundObservations) {
            expect(obs.leakedFlags, `no internal flags may leak on wire in round ${obs.round}`).toEqual([]);
            expect(obs.hasCookedChatThought, `plugin-lane regex must cook chat floor <thought> in round ${obs.round}`).toBe(true);
        }
        for (const roundIdx of [1, 2]) {
            const obs = roundObservations[roundIdx];
            expect(obs.replayedAssistantContent, `round ${obs.round} must replay verbatim {{user}} and <thought>`).toBe(ROUND1_COT);
            expect(obs.pairedToolContent, `round ${obs.round} must replay paired tool confirmation`).toContain('Recorded create character_sheet (ref: c1).');
            expect(obs.pairedToolContent, `round ${obs.round} must instruct the model to finish with luker_rpg_extract_done`).toContain('luker_rpg_extract_done');
        }

        // Zero retry toasts and zero error toasts.
        const toasts = await page.evaluate(() => window.__toastCaptures.slice());
        const retryToasts = toasts.filter((item) => RETRY_TOAST_RE.test(item.text));
        const errorToasts = toasts.filter((item) => item.isError);
        expect(retryToasts, 'continuation must not trigger retry toasts').toEqual([]);
        expect(errorToasts, 'continuation must not trigger error toasts').toEqual([]);

        // Verify persisted store contains both nodes linked by an edge via read-only inspection.
        const graphLinkCheck = await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            const mg = ctx.getExtensionApi?.('memory-graph');
            const session = await mg?.openSession?.(ctx);
            if (!session) return { error: 'no session' };
            const nodes = session.listVisibleCandidates({});
            const charNode = nodes.find((n) => n.type === 'character_sheet' && n.title === 'Ash');
            const eventNode = nodes.find((n) => n.type === 'event' && String(n.fields?.summary || '').includes('Ash studied the drifted buoy line.'));
            if (!charNode || !eventNode) {
                return { error: 'missing nodes', count: nodes.length };
            }
            const edgeSummary = session.getEdgeSummary(eventNode.id, { visibleNodeIds: [eventNode.id, charNode.id] });
            return {
                charTitle: charNode.title,
                eventSummary: String(eventNode.fields?.summary || ''),
                relations: edgeSummary.relations.map((r) => r.relation),
                neighborIds: edgeSummary.sample_neighbors.map((n) => n.id),
                charId: charNode.id,
            };
        });
        expect(graphLinkCheck.error).toBeUndefined();
        expect(graphLinkCheck.charTitle).toBe('Ash');
        expect(graphLinkCheck.eventSummary).toBe(EVENT_SUMMARY_STORED);
        expect(graphLinkCheck.relations).toContain('mentions');
        expect(graphLinkCheck.neighborIds).toContain(graphLinkCheck.charId);
    });
});

test.describe('#77 — extractMaxContinuations = 0 disables continuation via real Settings UI', () => {
    let server, mock;
    let retryWireObservations = [];

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        mock = await startMockLLM({ scriptedReplies: [SETUP_REPLY] });
        server = await startServer({ scope, batchKey: 'memorygraph', scenarioId: 'extract-continuation-disabled' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        writeEmbeddedCharacter({ dataRoot: server.dataRoot });

        let extractRound = 0;
        mock.scriptCompletion((req) => {
            const names = req.toolNames || [];
            if (!names.includes(EXTRACT_EVENT_TOOL)) {
                return null;
            }
            extractRound += 1;
            const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
            const hasRetryReminder = messages.some((m) =>
                m?.role === 'user'
                && String(m.content ?? '').includes('Previous extraction attempt failed.'),
            );
            const hasToolMessage = messages.some((m) => m?.role === 'tool');
            const hasReplayedAssistantToolCalls = messages.some((m) =>
                m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
            );
            retryWireObservations.push({
                round: extractRound,
                hasRetryReminder,
                hasToolMessage,
                hasReplayedAssistantToolCalls,
            });
            if (extractRound === 1) {
                return {
                    toolCalls: [{
                        name: EXTRACT_EVENT_TOOL,
                        arguments: { summary: ROUND1_RETRY_SUMMARY, links: [], no_link_reason: 'mock' },
                    }],
                };
            }
            return {
                toolCalls: [
                    { name: EXTRACT_EVENT_TOOL, arguments: { summary: ROUND2_RETRY_SUMMARY, links: [], no_link_reason: 'mock' } },
                    { name: DONE_TOOL, arguments: {} },
                ],
            };
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
    });

    test.setTimeout(180_000);

    test('extractMaxContinuations = 0 forces a fresh retry instead of continuing', async ({ page }) => {
        retryWireObservations = [];
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

        await sendMessageAndAwaitReply(page, SETUP_TURN);
        await installToastObserver(page);

        await setMgSettings(page, {
            enabled: true,
            autoExtractionEnabled: false,
            autoCompressionEnabled: false,
            extractConcurrent: false,
            extractMaxContinuations: 0,
            toolCallRetryMax: 1,
        });

        // Verify the `?` help button exists beside `[data-field-key="extractMaxContinuations"]`
        // and the technical summary live-reflects `0`.
        const techSection = page.locator('.wbench .mlens [data-settings-section="technical"]').first();
        const contField = techSection.locator('[data-field-key="extractMaxContinuations"]').first();
        const helpBtn = contField.locator('.luker-field-help').first();
        await expect(helpBtn).toBeVisible();
        await helpBtn.click();
        const helpPopup = page.locator('dialog.popup[open]').last();
        await expect(helpPopup).toBeVisible();
        await helpPopup.locator('.popup-button-ok').first().click();
        await expect(helpPopup).toHaveCount(0);

        const contToken = techSection
            .locator('[data-bsum-id="mg-technical"] button.luker-bsum-tok[data-bsum-fields="extractMaxContinuations"]')
            .first();
        await expect(contToken).toHaveText('0');

        await fillMgGraph(page, { closeAfter: true });

        await expect.poll(() => extractionRecords(mock).length, {
            timeout: 120_000,
            intervals: [200, 300, 500, 1000],
        }).toBe(2);

        await expect.poll(async () => {
            const state = await readMemoryGraphState(page);
            return state.nodes.some((n) => n.type === 'event' && n.fields?.summary === ROUND2_RETRY_SUMMARY);
        }, {
            timeout: 120_000,
            intervals: [200, 300, 500, 1000],
        }).toBe(true);

        expect(retryWireObservations).toHaveLength(2);
        expect(retryWireObservations[0]).toEqual({
            round: 1,
            hasRetryReminder: false,
            hasToolMessage: false,
            hasReplayedAssistantToolCalls: false,
        });
        expect(retryWireObservations[1]).toEqual({
            round: 2,
            hasRetryReminder: true,
            hasToolMessage: false,
            hasReplayedAssistantToolCalls: false,
        });

        const toasts = await page.evaluate(() => window.__toastCaptures.slice());
        const retryToasts = toasts.filter((item) => RETRY_TOAST_RE.test(item.text));
        const errorToasts = toasts.filter((item) => item.isError);
        expect(retryToasts, 'exactly one retry toast when continuation is disabled').toHaveLength(1);
        expect(retryToasts[0].text).toMatch(/incomplete|不完整/);
        expect(errorToasts).toEqual([]);

        const finalState = await readMemoryGraphState(page);
        expect(finalState.nodes.some((n) => n.fields?.summary === ROUND1_RETRY_SUMMARY)).toBe(false);
    });
});
