// tests/e2e/memorygraph/03-crawl-continuation-and-compression.e2e.js
//
// Consolidated Memory Graph crawl extraction, rollup compression, and
// extraction continuation tests:
//   - crawl tool loop, error observations, local-slice extraction, streaming preset follow-through
//   - non-event rollup summary compression, fail-loud error stop, recovery, restart, Lens UI
//   - multi-turn extraction continuation & extractMaxContinuations=0 retry fallback

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { disableTagImportPopup, writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    closeExtensionsDrawer,
    closeTopDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    openTopDrawer,
    reloadAndAwait,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { closeWorkbench, workbenchWindow } from '../_lib/ui-workbench.js';
import { selectGroupedPresetOption } from '../_lib/ui-grouped-preset-select.js';
import {
    fillMgGraph,
    openMemoryWorkspace,
    openMgSchemaEditor,
    setMgSettings,
} from '../_lib/ui-mg-varops.js';
import {
    CRAWL_INSPECT_TOOL,
    EXTRACT_EVENT_TOOL,
    chatCompletionRecords,
    disableMemoryGraphInSettingsFile,
    readMemoryGraphState,
    toolNamesOf,
    userPromptOf,
} from './_runner-helpers.js';

const MOMENT_TOOL = 'luker_rpg_extract_moment_create';
const CREATE_CHAR_TOOL = 'luker_rpg_extract_character_sheet_create';
const DONE_TOOL = 'luker_rpg_extract_done';
const SUMMARY_TOOL = 'luker_rpg_summary';

const RETRY_TOAST_RE = /retrying|正在重试|正在重試/;

function extractionRecords(mock, fromIndex = 0) {
    return chatCompletionRecords(mock, fromIndex).filter((r) => {
        const tools = Array.isArray(r.body?.tools) ? r.body.tools : [];
        return tools.some((t) => t?.function?.name === DONE_TOOL);
    });
}

function messageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === 'string' ? part : (part?.text || ''))).join('');
    }
    return '';
}

function extractionBatchSeq(messages) {
    const seqs = [];
    for (const message of Array.isArray(messages) ? messages : []) {
        const text = messageText(message?.content);
        const re = /<seq>(\d+)<\/seq>/g;
        let match;
        while ((match = re.exec(text)) !== null) {
            seqs.push(Number(match[1]));
        }
    }
    return seqs.length > 0 ? Math.max(...seqs) : null;
}

async function connectCustomApiViaUI(page) {
    await openTopDrawer(page, 'sys-settings-button');
    await page.locator('#api_button_openai').click();
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
    await closeTopDrawer(page, 'sys-settings-button');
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

async function readStoreSnapshot(page) {
    return page.evaluate(async () => {
        const ctx = window.Luker.getContext();
        const main = await import('/scripts/extensions/memory-graph/main.js');
        const store = await main.ensureMemoryStoreLoaded(ctx);
        if (!store) return null;
        const nodes = Object.values(store.nodes || {}).map((node) => ({
            id: String(node.id || ''),
            type: String(node.type || ''),
            title: String(node.title || ''),
            fields: JSON.parse(JSON.stringify(node.fields || {})),
            parentId: String(node.parentId || ''),
            childrenIds: Array.isArray(node.childrenIds) ? node.childrenIds.slice() : [],
            archived: Boolean(node.archived),
            semanticRollup: Boolean(node.semanticRollup),
            semanticDepth: Number(node.semanticDepth || 0),
            seqTo: Number(node.seqTo ?? 0),
        }));
        return {
            appliedSeqTo: Number(store.appliedSeqTo ?? 0),
            nodes,
        };
    });
}

async function readMomentSchemaSpec(page) {
    return page.evaluate(() => {
        const ctx = window.Luker.getContext();
        const mg = ctx.getExtensionApi?.('memory-graph');
        const info = mg?.getSchemaScopeInfo?.(ctx);
        return Array.isArray(info?.schema) ? info.schema.find((t) => t?.id === 'moment') || null : null;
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

test.describe('Memory Graph — rollup compression and multi-turn continuation', () => {
    test('fail-loud compression stops batch 3 and preserves leaves; retry fill creates single-summary rollup rendered in Lens', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const RP_TURNS = [
            {
                user: 'Ash, the storm lantern sputtered out above the headland steps. Did you bring the spare flint from the boathouse?',
                reply: '*Ash kneels beside the lantern housing, shielding the glass with her wool cloak before striking a spark.* "Found it tucked behind the dry ropes. Here—keep the wind off my hands until the wick catches."',
            },
            {
                user: 'The tide washed a carved cedar compass onto the shingle below the pier. Take a look at the lid.',
                reply: '*Ash turns the salt-bleached case over, thumb tracing the worn compass rose etched into the cedar.* "My father used this mark on his soundings. Keep it dry inside your coat tonight."',
            },
            {
                user: 'The third buoy bell finally rang across the channel—the salt-mark skiff made it past the breakers.',
                reply: '*Ash lowers her spyglass and lets out a long breath into the mist.* "Three lanterns lit on the far spit. They made the crossing cleanly before the surge."',
            },
        ];
        const EVENT_SUMMARIES = {
            1: 'Time: Dusk\nPlace: Headland steps\n\nAsh relit the storm lantern with the spare boathouse flint.',
            2: 'Time: Nightfall\nPlace: Shingle beach\n\nA carved cedar compass washed ashore and Ash recognized her father’s sounding mark.',
            3: 'Time: Late night\nPlace: Bryn watchpost\n\nThree lanterns on the far spit confirmed the salt-mark skiff cleared the reef.',
        };
        const MOMENT_FIXTURES = {
            1: {
                title: 'Storm Lantern Relit',
                when: 'Dusk, headland steps',
                detail: 'Ash shielded the wick with her cloak while striking the boathouse flint.',
                meaning: 'First quiet moment of trust in the gale.',
            },
            2: {
                title: 'Cedar Compass Gift',
                when: 'Nightfall, shingle beach',
                detail: 'Ash recognized her father’s mark on the salvaged compass and entrusted it to you.',
                meaning: 'Shared a family heirloom across the watch.',
            },
            3: {
                title: 'Channel Crossing Signal',
                when: 'Late night, watchpost rail',
                detail: 'Three lanterns flared across the channel confirming the skiff cleared the breakers.',
                meaning: 'Relief after the longest watch.',
            },
        };
        const ROLLUP_SUMMARY = 'Ash and you forged quiet trust on the headland—relighting the storm lantern together and sharing her father’s cedar compass.';

        let shouldFailCompression = true;
        const extractionCalls = [];
        const compressionCalls = [];

        const mock = await startMockLLM({
            scriptedReplies: RP_TURNS.map((t) => t.reply),
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'rollup-summary-fail-loud' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                overrides: {
                    first_mes: '',
                    alternate_greetings: [],
                    chat: 'Ash the Cartographer - Rollup E2E',
                },
            });

            mock.scriptCompletion((req) => {
                const names = req.toolNames || [];
                if (names.includes(SUMMARY_TOOL)) {
                    compressionCalls.push({
                        toolNames: names.slice(),
                        systemText: (req.systemPrompts || []).join('\n'),
                        userText: (req.userMessages || []).join('\n'),
                    });
                    if (shouldFailCompression) {
                        return {
                            toolCalls: [{ name: SUMMARY_TOOL, arguments: { summary: '' } }],
                        };
                    }
                    return {
                        toolCalls: [{ name: SUMMARY_TOOL, arguments: { summary: ROLLUP_SUMMARY } }],
                    };
                }

                if (names.includes(DONE_TOOL) && names.includes(EXTRACT_EVENT_TOOL)) {
                    const seq = extractionBatchSeq(req.body?.messages);
                    extractionCalls.push({ seq, toolNames: names.slice() });
                    const toolCalls = [
                        {
                            name: EXTRACT_EVENT_TOOL,
                            arguments: {
                                summary: EVENT_SUMMARIES[seq] || `Time: Night\nPlace: Bryn watchpost\n\nEvent ${seq}.`,
                                links: [],
                                no_link_reason: 'mock',
                            },
                        },
                    ];
                    if (names.includes(MOMENT_TOOL) && MOMENT_FIXTURES[seq]) {
                        toolCalls.push({
                            name: MOMENT_TOOL,
                            arguments: { ...MOMENT_FIXTURES[seq] },
                        });
                    }
                    toolCalls.push({ name: DONE_TOOL, arguments: {} });
                    return { toolCalls };
                }

                return null;
            });

            await awaitMainUI(page, server.baseURL);
            await connectCustomApiViaUI(page);
            await selectCharacterByName(page, 'Ash the Cartographer');

            await setMgSettings(page, { enabled: false }, { closeAfter: true });

            for (const turn of RP_TURNS) {
                await sendMessageAndAwaitReply(page, turn.user);
            }
            await expect(page.locator('#chat .mes')).toHaveCount(6);
            expect(extractionCalls, 'no extraction should fire while MG is off').toHaveLength(0);

            await setMgSettings(page, {
                autoExtractionEnabled: false,
                autoCompressionEnabled: true,
                recallEnabled: false,
                extractMode: 'oneshot',
                extractConcurrent: false,
                updateEvery: 1,
                extractBatchTurns: 1,
                extractExcludeRecentTurns: 0,
                toolCallRetryMax: 0,
                enabled: true,
            });
            const settingsLens = workbenchWindow(page).locator('.mlens').first();
            await expect(settingsLens.locator('.ml-settings-sticky')).not.toHaveClass(/\bis-dirty\b/, { timeout: 10_000 });

            const schema = await openMgSchemaEditor(page);
            await schema.locator('.ml-schema-list-actions button')
                .filter({ hasText: /^(Apply template|套用模板|套用範本)$/ })
                .first()
                .click();

            const tplModal = page.locator('.wbench .mlens .ml-dialog-backdrop:has(.ml-tpls)').last();
            await tplModal.waitFor({ state: 'visible', timeout: 5000 });
            await tplModal.locator('button.ml-tpl[data-id="romance"]').click();
            await expect(tplModal.locator('button.ml-tpl[data-id="romance"]')).toHaveAttribute('aria-checked', 'true');
            await tplModal.locator('.ml-schema-modal-foot .lw-btn.is-primary').first().click();
            await tplModal.waitFor({ state: 'detached', timeout: 5000 });

            const momentTypeBtn = schema.locator('.ml-schema-list .ml-schema-type', {
                has: page.locator('.ml-schema-type-name', { hasText: /^(Memorable moment|纪念时刻|紀念時刻)$/ }),
            }).first();
            await momentTypeBtn.click();
            await expect(momentTypeBtn).toHaveAttribute('aria-selected', 'true');

            const compressionSwitch = schema.locator('.ml-schema-flags button.ml-schema-flag[role="switch"]', {
                has: page.locator('.ml-schema-flag-title', { hasText: /^(Merge into summaries automatically|自动合并成摘要|自動合併成摘要)$/ }),
            }).first();
            await compressionSwitch.scrollIntoViewIfNeeded();
            await expect(compressionSwitch).toHaveAttribute('aria-checked', 'false');
            await compressionSwitch.click();
            await expect(compressionSwitch).toHaveAttribute('aria-checked', 'true');

            const advSection = schema.locator('.ml-aiset').first();
            await advSection.scrollIntoViewIfNeeded();

            const thresholdInput = advSection.locator('.ml-aiset-field', {
                has: page.locator('.ml-aiset-label', { hasText: /^(Threshold|阈值|閾值)$/ }),
            }).locator('input').first();
            const fanInInput = advSection.locator('.ml-aiset-field', {
                has: page.locator('.ml-aiset-label', { hasText: /^(Fan-In|扇入)$/ }),
            }).locator('input').first();
            const keepRecentInput = advSection.locator('.ml-aiset-field', {
                has: page.locator('.ml-aiset-label', { hasText: /^(Keep Recent Leaves|保留最近叶子|保留最近葉節點)$/ }),
            }).locator('input').first();

            await thresholdInput.fill('2');
            await fanInInput.fill('2');
            await keepRecentInput.fill('0');
            await expect(thresholdInput).toHaveValue('2');
            await expect(fanInInput).toHaveValue('2');
            await expect(keepRecentInput).toHaveValue('0');

            const schemaSaveBtn = schema.locator('.ml-schema-bar .lw-btn.is-primary').first();
            await expect(schemaSaveBtn).toBeEnabled({ timeout: 5000 });
            await schemaSaveBtn.click();

            const confirmModal = page.locator('.wbench .mlens .ml-dialog-backdrop:has(.ml-schema-modal)').last();
            await confirmModal.waitFor({ state: 'visible', timeout: 5000 });
            const settingsSavedPromise = page.waitForResponse((res) => {
                const path = new URL(res.url()).pathname;
                return (path === '/api/settings/save' || path === '/api/settings/patch') && res.request().method() === 'POST';
            });
            await confirmModal.locator('.ml-schema-modal-foot .lw-btn.is-primary').first().click();
            await confirmModal.waitFor({ state: 'detached', timeout: 10_000 });
            expect((await settingsSavedPromise).ok()).toBe(true);
            await expect(schemaSaveBtn).toBeDisabled({ timeout: 10_000 });

            const savedMomentSpec = await readMomentSchemaSpec(page);
            expect(savedMomentSpec).not.toBeNull();
            expect(savedMomentSpec.tableColumns).toEqual(['title', 'when', 'detail', 'meaning']);
            expect(savedMomentSpec.latestOnly).toBe(false);
            expect(savedMomentSpec.compression).toMatchObject({
                mode: 'hierarchical',
                threshold: 2,
                fanIn: 2,
                keepRecentLeaves: 0,
            });

            await installToastObserver(page);
            shouldFailCompression = true;
            await fillMgGraph(page, { closeAfter: false });

            const fillBtn = settingsLens.locator('[data-settings-section="operations"] button')
                .filter({ hasText: /^(Fill Graph|补全图谱|補全圖譜)$/ })
                .first();

            await expect.poll(
                () => page.evaluate(() => (window.__toastCaptures || []).filter((t) => t.isError)),
                { timeout: 120_000, intervals: [200, 300, 500] },
            ).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    isError: true,
                    text: expect.stringMatching(/Memory graph operation failed|记忆图操作失败|記憶圖操作失敗/),
                }),
            ]));
            await expect(fillBtn).toBeEnabled({ timeout: 30_000 });

            expect(extractionCalls.map((c) => c.seq), 'batch 3 extraction must not fire after batch 2 compression fails')
                .toEqual([1, 2]);
            expect(compressionCalls, 'exactly one compression call should have fired after batch 2').toHaveLength(1);
            expect(compressionCalls[0].toolNames).toEqual([SUMMARY_TOOL]);
            expect(compressionCalls[0].userText).toContain('"when"');
            expect(compressionCalls[0].userText).toContain('"detail"');
            expect(compressionCalls[0].userText).toContain('"meaning"');
            expect(compressionCalls[0].userText).toContain(MOMENT_FIXTURES[1].detail);
            expect(compressionCalls[0].userText).toContain(MOMENT_FIXTURES[2].detail);

            const afterFailedFill = await readStoreSnapshot(page);
            expect(afterFailedFill).not.toBeNull();
            expect(afterFailedFill.appliedSeqTo).toBe(2);

            const failedEvents = afterFailedFill.nodes.filter((n) => n.type === 'event');
            const failedMoments = afterFailedFill.nodes.filter((n) => n.type === 'moment');
            expect(failedEvents).toHaveLength(2);
            expect(failedMoments).toHaveLength(2);
            expect(failedMoments.some((n) => n.semanticRollup)).toBe(false);
            for (const leaf of failedMoments) {
                expect(leaf.parentId).toBe('');
                expect(leaf.archived).toBe(false);
            }

            shouldFailCompression = false;
            await fillMgGraph(page, { closeAfter: false });

            await expect.poll(() => compressionCalls.length, { timeout: 120_000, intervals: [200, 300, 500] }).toBe(2);
            await expect(fillBtn).toBeEnabled({ timeout: 60_000 });

            expect(extractionCalls.map((c) => c.seq)).toEqual([1, 2, 3]);
            expect(compressionCalls[1].toolNames).toEqual([SUMMARY_TOOL]);
            expect(compressionCalls[1].userText).toContain('"when"');
            expect(compressionCalls[1].userText).toContain('"detail"');
            expect(compressionCalls[1].userText).toContain('"meaning"');

            const afterRecoveredFill = await readStoreSnapshot(page);
            expect(afterRecoveredFill).not.toBeNull();
            expect(afterRecoveredFill.appliedSeqTo).toBe(3);

            const checkRollupStore = (snap) => {
                const events = snap.nodes.filter((n) => n.type === 'event');
                const moments = snap.nodes.filter((n) => n.type === 'moment');
                const rollups = moments.filter((n) => n.semanticRollup);
                const leaves = moments.filter((n) => !n.semanticRollup);

                expect(events).toHaveLength(3);
                expect(rollups).toHaveLength(1);
                expect(leaves).toHaveLength(3);

                const rollup = rollups[0];
                expect(rollup.semanticDepth).toBe(1);
                expect(rollup.archived).toBe(false);
                expect(Object.keys(rollup.fields)).toEqual(['summary']);
                expect(rollup.fields.summary).toBe(ROLLUP_SUMMARY);
                expect(rollup.childrenIds).toHaveLength(2);

                const childSet = new Set(rollup.childrenIds);
                const rollupChildren = leaves.filter((n) => childSet.has(n.id));
                const remainingLeaf = leaves.find((n) => !childSet.has(n.id));

                expect(rollupChildren).toHaveLength(2);
                for (const child of rollupChildren) {
                    expect(child.parentId).toBe(rollup.id);
                    expect(child.archived).toBe(false);
                }
                expect(remainingLeaf).toBeDefined();
                expect(remainingLeaf.seqTo).toBe(3);
                expect(remainingLeaf.parentId).toBe('');
                expect(remainingLeaf.archived).toBe(false);

                return { rollup, rollupChildren, remainingLeaf };
            };

            const preRestart = checkRollupStore(afterRecoveredFill);
            await closeWorkbench(page);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');

            await expect.poll(async () => {
                const snap = await readStoreSnapshot(page);
                return snap?.nodes?.length ?? 0;
            }, { timeout: 30_000, intervals: [200, 300, 500] }).toBeGreaterThanOrEqual(7);

            const postRestart = await readStoreSnapshot(page);
            expect(postRestart.appliedSeqTo).toBe(3);
            const persisted = checkRollupStore(postRestart);
            expect(persisted.rollup.id).toBe(preRestart.rollup.id);

            const postRestartSettingsLens = await openMemoryWorkspace(page, { subview: 'settings' });
            await expect(postRestartSettingsLens.locator('.ml-settings [data-field-key="enabled"]').first())
                .toHaveAttribute('aria-checked', 'true');
            const postRestartMomentSpec = await readMomentSchemaSpec(page);
            expect(postRestartMomentSpec).not.toBeNull();
            expect(postRestartMomentSpec.tableColumns).toEqual(['title', 'when', 'detail', 'meaning']);
            expect(postRestartMomentSpec.compression).toMatchObject({
                mode: 'hierarchical',
                threshold: 2,
                fanIn: 2,
                keepRecentLeaves: 0,
            });

            const lens = await openMemoryWorkspace(page, { subview: 'table' });
            const win = workbenchWindow(page);
            const maxBtn = win.locator('button[aria-label="Maximize"], button[aria-label="最大化"], button[aria-label="放大"]').first();
            await maxBtn.waitFor({ state: 'visible', timeout: 5000 });
            await maxBtn.click();
            await expect(lens).not.toHaveClass(/\bis-compact\b/, { timeout: 10_000 });

            const momentTab = lens.locator('.ml-table-head .lw-seg-btn').filter({
                has: page.locator('.lw-seg-label', { hasText: /^(Memorable moment|纪念时刻|紀念時刻)$/ }),
            }).first();
            await momentTab.waitFor({ state: 'visible', timeout: 10_000 });
            await momentTab.click();
            await expect(momentTab).toHaveAttribute('aria-pressed', 'true');

            const rollupRow = lens.locator(`.ml-table tbody tr[data-id="${persisted.rollup.id}"]`);
            await rollupRow.waitFor({ state: 'visible', timeout: 10_000 });
            await expect(rollupRow.locator('.ml-td-title .ml-tl-tag')).toBeVisible();

            const rollupBodyCells = rollupRow.locator('td:not(.ml-td-title):not(.ml-td-num):not(.ml-td-ctx)');
            await expect(rollupBodyCells).toHaveCount(1);
            await expect(rollupBodyCells.first()).toHaveAttribute('colspan', '3');
            await expect(rollupBodyCells.first()).toContainText(ROLLUP_SUMMARY);

            const leafRow = lens.locator(`.ml-table tbody tr[data-id="${persisted.remainingLeaf.id}"]`);
            await expect(leafRow).toBeVisible();
            await expect(leafRow.locator('td:not(.ml-td-title):not(.ml-td-num):not(.ml-td-ctx)')).toHaveCount(3);

            await rollupRow.click();

            const inspector = lens.locator('.ml-inspector');
            await expect(inspector).toBeVisible({ timeout: 10_000 });
            await expect(inspector.locator('.ml-insp-head .ml-tl-tag')).toBeVisible();
            await expect(inspector.locator('.ml-insp-fields')).toHaveCount(0);

            const prose = inspector.locator('.ml-insp-prose');
            await expect(prose).toBeVisible();
            await expect(prose).toContainText(ROLLUP_SUMMARY);

            const childLinks = inspector.locator('.ml-insp-children .ml-nodelink');
            await expect(childLinks).toHaveCount(2);
            await expect(childLinks.locator('.ml-nodelink-title')).toHaveText([
                MOMENT_FIXTURES[1].title,
                MOMENT_FIXTURES[2].title,
            ]);
        } finally {
            await mock?.stop();
        }
    });

    test('multi-turn continuation succeeds without retry toast and preserves CoT + tool results untouched on the wire', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const SETUP_TURN = 'The reef line shifted overnight; the third buoy drags its mooring.';
        const SETUP_REPLY = '<thought>Checking tide tables before answering.</thought> *Ash folds the chart and studies the buoy line.* "Then we move before the turn of the tide."';
        const ROUND1_COT = '<thought>Step 1 for {{user}}: create character first, then event, then done.</thought>';
        const EVENT_SUMMARY = '时间：潮汐前\n地点：礁线\n\nAsh studied the drifted buoy line.';
        const EVENT_SUMMARY_STORED = EVENT_SUMMARY.replace(/\s+/g, ' ').trim();
        const roundObservations = [];

        const mock = await startMockLLM({ scriptedReplies: [SETUP_REPLY] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'extract-continuation' });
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

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

            await createPluginRequestThoughtStripperViaUI(page);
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

            const toasts = await page.evaluate(() => window.__toastCaptures.slice());
            const retryToasts = toasts.filter((item) => RETRY_TOAST_RE.test(item.text));
            const errorToasts = toasts.filter((item) => item.isError);
            expect(retryToasts, 'continuation must not trigger retry toasts').toEqual([]);
            expect(errorToasts, 'continuation must not trigger error toasts').toEqual([]);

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
        } finally {
            await mock?.stop();
        }
    });

    test('extractMaxContinuations = 0 forces a fresh retry instead of continuing', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const SETUP_TURN = 'The reef line shifted overnight; the third buoy drags its mooring.';
        const SETUP_REPLY = '<thought>Checking tide tables before answering.</thought> *Ash folds the chart and studies the buoy line.* "Then we move before the turn of the tide."';
        const ROUND1_RETRY_SUMMARY = '时间：潮汐前；未完成的第一轮摘要。';
        const ROUND2_RETRY_SUMMARY = '时间：潮汐前；禁用续轮后重试完成的摘要。';
        const retryWireObservations = [];

        const mock = await startMockLLM({ scriptedReplies: [SETUP_REPLY] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'extract-continuation-disabled' });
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
        } finally {
            await mock?.stop();
        }
    });

    test('crawl extraction mode explores before extracting, surfaces errors, and honors streaming preset', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const TURNS = [
            'The harbor ledger lists a missing cargo manifest for the third time this season.',
            'I found the manifest hidden behind the customs house shutters.',
            'The harbormaster wants the manifest delivered before the evening tide.',
        ];
        const isCrawlRecord = (record) => toolNamesOf(record.body).includes(CRAWL_INSPECT_TOOL);
        const isExtractionRecord = (record) => toolNamesOf(record.body).includes(EXTRACT_EVENT_TOOL);

        const mock = await startMockLLM({ scriptedReplies: [...TURNS] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'crawl-extract' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream: true });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });
            disableMemoryGraphInSettingsFile(server.dataRoot);

            mock.scriptCompletion((req) => {
                const names = req.toolNames || [];
                if (names.includes(CRAWL_INSPECT_TOOL)) {
                    const userText = (req.userMessages || []).join('\n');
                    const roundMatch = /Exploration round (\d+)\//.exec(userText);
                    const round = roundMatch ? Number(roundMatch[1]) : 1;
                    if (round === 1 && !userText.includes('not_found')) {
                        return {
                            toolCalls: [
                                { name: CRAWL_INSPECT_TOOL, arguments: { node_id: 'n_nonexistent' } },
                            ],
                        };
                    }
                    if (userText.includes('not_found')) {
                        return {
                            toolCalls: [
                                { name: 'luker_rpg_extract_crawl_done', arguments: { reason: 'enough context' } },
                            ],
                        };
                    }
                    return {
                        toolCalls: [
                            { name: 'luker_rpg_extract_crawl_done', arguments: { reason: 'fallback' } },
                        ],
                    };
                }
                if (names.includes(EXTRACT_EVENT_TOOL)) {
                    return {
                        toolCalls: [
                            { name: EXTRACT_EVENT_TOOL, arguments: { summary: '时间：傍晚涨潮前；Ash 在海关百叶窗后找到遗失的货单。', links: [], no_link_reason: 'No related node is recorded yet.' } },
                            { name: DONE_TOOL, arguments: {} },
                        ],
                    };
                }
                return null;
            });

            await awaitMainUI(page, server.baseURL);
            await expect(page.locator('#stream_toggle')).toBeChecked();
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

            for (const turn of TURNS) {
                await sendMessageAndAwaitReply(page, turn);
            }

            await setMgSettings(page, {
                enabled: true,
                autoExtractionEnabled: true,
                extractMode: 'crawl',
            });
            // Auxiliary tasks default to built-in `plugin-only` (`stream_openai: false`).
            // Select `luker:current-preset` so crawl and extraction follow the active
            // main preset's streaming flag (`stream: true`).
            const settingsLens = await openMemoryWorkspace(page, { subview: 'settings' });
            await selectGroupedPresetOption(
                page,
                settingsLens.locator('.ml-settings [data-field-key="extractPresetName"] .luker-gpselect').first(),
                'luker:current-preset',
            );
            await fillMgGraph(page, { closeAfter: true });

            await expect.poll(() => mock.requests.filter(isCrawlRecord).length, { timeout: 120_000 })
                .toBeGreaterThanOrEqual(1);

            const firstCrawl = mock.requests.find(isCrawlRecord).body;
            const crawlToolNames = toolNamesOf(firstCrawl);
            for (const expected of [
                'luker_rpg_extract_crawl_inspect',
                'luker_rpg_extract_crawl_neighbors',
                'luker_rpg_extract_crawl_search',
                'luker_rpg_extract_crawl_done',
            ]) {
                expect(crawlToolNames).toContain(expected);
            }

            const firstCrawlUser = userPromptOf(firstCrawl);
            expect(firstCrawlUser).toContain('<dialogue_batch>');
            expect(firstCrawlUser).toContain('<candidate_nodes>');
            expect(firstCrawlUser).toContain('half-folded chart');
            expect(firstCrawlUser).not.toContain('\\n');

            const crawlSystem = firstCrawl.messages.filter(m => m?.role === 'system').map(m => String(m.content ?? '')).join('\n');
            expect(crawlSystem).toContain('memory-graph crawler');

            await expect.poll(() => mock.requests.filter(isCrawlRecord).filter(r => userPromptOf(r.body).includes('not_found')).length, {
                message: 'bogus inspect must surface a not_found error observation to the next round',
                timeout: 120_000,
            }).toBeGreaterThanOrEqual(1);

            await expect.poll(() => mock.requests.filter(isExtractionRecord).length, { timeout: 120_000 })
                .toBeGreaterThanOrEqual(2);

            expect(mock.requests.filter(isExtractionRecord).map(r => userPromptOf(r.body)).join('\n')).toContain('crawled_local_slice');

            const readTotals = () => mock.requests.filter(isExtractionRecord).map(r => {
                const m = /semantic_node_total\\?"?\s*:\s*(\d+)/.exec(JSON.stringify(r.body.messages));
                return m ? Number(m[1]) : null;
            }).filter(v => v !== null);
            expect(readTotals().length, 'semantic_node_total must appear in extraction payloads').toBeGreaterThanOrEqual(1);
            await expect.poll(() => readTotals().some(v => v >= 1), {
                message: 'later extraction batches must see a nonzero as-of graph total',
                timeout: 120_000,
            }).toBe(true);
            for (const total of readTotals()) {
                expect(Number.isInteger(total) && total >= 0).toBe(true);
            }

            for (const record of mock.requests.filter(r => isCrawlRecord(r) || isExtractionRecord(r))) {
                expect(record.body?.stream === true, 'memory-graph request stream flag must be true').toBe(true);
            }
        } finally {
            await mock?.stop();
        }
    });
});
