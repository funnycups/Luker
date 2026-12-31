// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Real-server & real-browser Playwright E2E suite for the Unified Workbench Agent:
//   Journey 1: Multi-round `wb_bash` (`rg` + `jq`) + `wb_edit`, live WS UI
//              rehydration, concurrent manual edit + browser reload, and
//              non-destructive `diff3` three-way Undo.
//   Journey 2: Live `app-use` (`wb_app_snapshot` -> `wb_app_interact` ->
//              `wb_app_capture` with `marks: true`) and physical screenshot
//              deletion from disk when deleting the Workbench session.
//   Journey 3: Upstream `context_length_exceeded` overflow -> automatic
//              tool-free reactive compaction (`X-Luker-Request-Source: workbench-agent`),
//              transparent retry, expandable "Context compacted" divider, and completion.
//   Journey 4: Extensibility (seeded `web_search`, adding & invoking a user
//              custom tool, unified Skill Manager filtered to `workbench` scope
//              with 4 bundled skills + live edit reflected in `<available_skills>`
//              and `wb_read`), native Character / World Info / Preset AI buttons,
//              and CardApp Studio launch under `card-app`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    openLukerSelect,
    reloadAndAwait,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import {
    disableTagImportPopup,
    openCharacterEditPanel,
    writeEmbeddedCharacter,
} from '../character/_helpers.js';
import { openWorldInfoDrawer, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { ensureOaiDrawerOpen, normalizeIterStudioSettings } from '../preset/_helpers.js';
import {
    closeWorkbench,
    deleteCurrentAskSession,
    openCardAppStudio,
    openExtensionSettingsCard,
    openWorkbench,
    selectEarlierAskSession,
    sendAskPrompt,
    setExtensionSettingMaster,
    switchWorkbenchTab,
    undoLatestAskDiffCard,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { readCodeEditorText, replaceCodeEditorText, waitForCodeEditor } from '../_lib/code-editor.js';
import { read as readPngCard } from '../../../src/character-card-parser.js';

const CHAR_NAME = 'Ash the Cartographer';
const CHAR_AVATAR = 'ash-unified-agent.png';
const WORLD_BOOK_NAME = 'bryn-beacon-ledger';

const DESC_LINE_1_ORIG = 'Line 1: Harbor chart index stands at North Pier Beacon.';
const DESC_LINE_1_AI = 'Line 1: Harbor chart index relocated to East Breakwater Lantern.';
const DESC_LINE_2 = 'Line 2: Sounding lead measurements are logged every slack tide.';
const DESC_LINE_3 = 'Line 3: Copper astrolabe calibrated for northern squalls.';
const DESC_LINE_4_ORIG = 'Line 4: Night watch handoff occurs at the fourth bell.';
const DESC_LINE_4_MANUAL = 'Line 4: Night watch handoff confirmed with brass foghorn signal.';

const INITIAL_DESCRIPTION = [
    DESC_LINE_1_ORIG,
    DESC_LINE_2,
    DESC_LINE_3,
    DESC_LINE_4_ORIG,
].join('\n');

const EXPECTED_BUNDLED_WORKBENCH_SKILLS = [
    'luker-authoring-playbooks',
    'luker-troubleshooting',
    'luker-ui-and-code-map',
    'luker-vfs-and-schemas',
];

function readCardFromDisk(dataRoot, avatarFile = CHAR_AVATAR) {
    const filePath = resolve(dataRoot, 'default-user', 'characters', avatarFile);
    return JSON.parse(readPngCard(readFileSync(filePath)));
}

function listAiAttachments(dataRoot) {
    const dir = join(dataRoot, 'default-user', 'user', 'images', '_ai_attachments');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(name => !name.startsWith('.')).sort();
}

function chatRequestsSince(mock, startIndex = 0) {
    return mock.requests
        .slice(startIndex)
        .filter(r => String(r.url || '').includes('/chat/completions'));
}

function flattenMessagesText(messages = []) {
    return (Array.isArray(messages) ? messages : [])
        .map((m) => {
            if (typeof m?.content === 'string') return m.content;
            if (Array.isArray(m?.content)) {
                return m.content
                    .filter(p => p?.type === 'text' && typeof p.text === 'string')
                    .map(p => p.text)
                    .join('\n');
            }
            return '';
        })
        .join('\n');
}

function startCapturingWorkbenchGenHeaders(page) {
    const captured = [];
    const onRequest = (req) => {
        if (req.url().includes('/api/backends/chat-completions/generate') && req.method() === 'POST') {
            captured.push({
                source: req.headers()['x-luker-request-source'] || '',
                body: req.postDataJSON?.() || null,
            });
        }
    };
    page.on('request', onRequest);
    return {
        entries: captured,
        stop: () => page.off('request', onRequest),
    };
}

function attachPageErrorTrap(page) {
    const pageErrors = [];
    const unexpectedConsoleErrors = [];
    const onPageError = (err) => pageErrors.push(`pageerror: ${err?.message || err}`);
    const onConsole = (msg) => {
        if (msg.type() !== 'error') return;
        const text = msg.text();
        // Default SD extension probes local SD WebUI on boot when no SD server is running.
        if (text.includes('SD WebUI returned an error') || text.startsWith('Failed to load resource:')) {
            return;
        }
        unexpectedConsoleErrors.push(`console.error: ${text}`);
    };
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    return {
        pageErrors,
        unexpectedConsoleErrors,
        allUnexpected() {
            return [...pageErrors, ...unexpectedConsoleErrors];
        },
        detach() {
            page.off('pageerror', onPageError);
            page.off('console', onConsole);
        },
    };
}

test.describe('Unified Workbench Agent — real-server & real-browser E2E journeys', () => {
    test.setTimeout(180_000);

    test('Journey 1: multi-round wb_bash (rg + jq) + wb_edit, live WS UI rehydration, concurrent manual edit + reload, and non-destructive diff3 Undo', async ({ resources, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const mock = await startMockLLM({});
        const trap = attachPageErrorTrap(page);
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'workbench',
                scenarioId: 'uwa-journey1-vfs-diff3-undo',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            writeWorldBook({
                dataRoot: server.dataRoot,
                name: WORLD_BOOK_NAME,
                entries: [
                    {
                        comment: 'north-pier-beacon',
                        key: ['north pier', 'beacon'],
                        content: 'The North Pier Beacon burns olive oil on a twelve-hour rotation.',
                        order: 100,
                    },
                ],
            });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHAR_AVATAR,
                overrides: {
                    name: CHAR_NAME,
                    description: INITIAL_DESCRIPTION,
                    extensions: { world: WORLD_BOOK_NAME },
                },
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHAR_NAME);
            // Send one real RP turn so the chat file is persisted on disk and
            // re-selecting Ash after page.reload() reopens the exact same chat scope.
            mock.scriptReply('*Ash dips the pen and notes the evening sounding.*');
            await sendMessageAndAwaitReply(page, 'Record the evening sounding before dusk.');
            await openCharacterEditPanel(page);
            const descArea = page.locator('#description_textarea');
            await expect(descArea).toHaveValue(INITIAL_DESCRIPTION, { timeout: 10_000 });

            // Wait for AI bridge WebSocket to register the active tab context.
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker?.getContext?.()?.aiBridge?.getTabId?.())), { timeout: 15_000 }).toBe(true);

            const reqStart = mock.requests.length;
            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [{
                            name: 'wb_bash',
                            arguments: {
                                command: [
                                    'jq -r ".data.description" /character/current/card.json',
                                    'rg -n -L "olive oil" /worldbooks/bound/',
                                    'ls /settings/regex',
                                ].join(' && '),
                            },
                        }],
                    };
                }
                if (turn === 1) {
                    return {
                        toolCalls: [{
                            name: 'wb_edit',
                            arguments: {
                                path: '/character/current/card.json',
                                old_string: DESC_LINE_1_ORIG,
                                new_string: DESC_LINE_1_AI,
                                replace_all: true,
                            },
                        }],
                    };
                }
                return {
                    text: 'Inspected the character card and bound world book, then updated line 1 of the character description.',
                };
            });

            await sendAskPrompt(page, 'Inspect Ash and the bound world book, then relocate the beacon reference on line 1 of description.');
            mock.clearScriptedCompletion();

            const win = workbenchWindow(page);
            await expect(win.locator('.wb-msg-ai').last()).toContainText('updated line 1 of the character description', { timeout: 30_000 });

            // Verify multi-round tool execution received genuine rg + jq stdout from LukerVfs.
            const chatReqs = chatRequestsSince(mock, reqStart);
            expect(chatReqs.length).toBeGreaterThanOrEqual(3);
            const round1ToolsBlob = flattenMessagesText(chatReqs[1].body?.messages || []);
            expect(round1ToolsBlob).toContain(DESC_LINE_1_ORIG);
            expect(round1ToolsBlob).toContain('burns olive oil on a twelve-hour rotation');
            expect(round1ToolsBlob).toContain('global.json');

            // Verify inline collapsible Unified Diff card + Undo button rendered under the reply.
            const diffCard = win.locator('.wb-diff-card').last();
            await expect(diffCard).toBeVisible({ timeout: 10_000 });
            const diffDetails = diffCard.locator('details.wb-diff-item').first();
            await expect(diffDetails).toBeVisible();
            await diffDetails.locator('> summary').click();
            await expect(diffDetails.locator('.wb-diff-pre')).toContainText(DESC_LINE_1_AI);
            await expect(diffCard.locator('.wb-diff-undo-btn')).toBeVisible();

            // Verify server persisted the AI edit to disk AND browser DOM rehydrated live via /api/ai/ws-bridge.
            const expectedAfterAi = [DESC_LINE_1_AI, DESC_LINE_2, DESC_LINE_3, DESC_LINE_4_ORIG].join('\n');
            expect(readCardFromDisk(server.dataRoot).data.description).toBe(expectedAfterAi);
            await expect(descArea).toHaveValue(expectedAfterAi, { timeout: 15_000 });

            // Close Workbench, reopen the character edit panel, perform a real concurrent manual edit on line 4, and save.
            await closeWorkbench(page);
            await openCharacterEditPanel(page);
            const concurrentManualDescription = [DESC_LINE_1_AI, DESC_LINE_2, DESC_LINE_3, DESC_LINE_4_MANUAL].join('\n');
            await descArea.fill(concurrentManualDescription);
            await descArea.blur();
            await expect.poll(() => readCardFromDisk(server.dataRoot).data.description, { timeout: 15_000 }).toBe(concurrentManualDescription);

            // Real full browser reload, resume Ash's persisted chat from the Welcome Screen,
            // reopen Workbench AI Assistant and select the persisted session.
            await reloadAndAwait(page, server.baseURL);
            const recentChatRow = page.locator('.recentChat', { hasText: CHAR_NAME }).first();
            await expect(recentChatRow).toBeVisible({ timeout: 15_000 });
            await recentChatRow.click();
            await expect(page.locator('#chat .mes').filter({ hasText: 'evening sounding' }).first()).toBeVisible({ timeout: 15_000 });
            await openCharacterEditPanel(page);
            await expect(page.locator('#description_textarea')).toHaveValue(concurrentManualDescription, { timeout: 10_000 });

            await switchWorkbenchTab(page, 'ask');
            await selectEarlierAskSession(page);

            // Click Undo -> diff3 three-way revert removes AI's line-1 change while preserving the manual line-4 edit.
            await undoLatestAskDiffCard(page);

            const expectedAfterUndo = [DESC_LINE_1_ORIG, DESC_LINE_2, DESC_LINE_3, DESC_LINE_4_MANUAL].join('\n');
            await expect.poll(() => readCardFromDisk(server.dataRoot).data.description, { timeout: 15_000 }).toBe(expectedAfterUndo);
            await expect(page.locator('#description_textarea')).toHaveValue(expectedAfterUndo, { timeout: 15_000 });

            await closeWorkbench(page);
            expect(trap.allUnexpected()).toEqual([]);
        } finally {
            trap.detach();
            await mock.stop();
        }
    });

    test('Journey 2: live app-use (wb_app_snapshot -> wb_app_interact -> wb_app_capture) and physical screenshot cleanup on session delete', async ({ resources, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const mock = await startMockLLM({});
        const trap = attachPageErrorTrap(page);
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'workbench',
                scenarioId: 'uwa-journey2-app-use-capture',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker?.getContext?.()?.aiBridge?.getTabId?.())), { timeout: 15_000 }).toBe(true);

            // Open Workbench AI Assistant (desktop floating window keeps #send_textarea visible at bottom).
            const win = await switchWorkbenchTab(page, 'ask');
            const sendTextarea = page.locator('#send_textarea');
            await expect(sendTextarea).toBeVisible();
            await expect(sendTextarea).toHaveValue('');
            expect(listAiAttachments(server.dataRoot)).toEqual([]);

            const DRAFT_TEXT = 'Inspecting the southern reef tide markers from the chat box.';
            let capturedRef = '';
            let captureAttachmentPath = '';

            mock.scriptCompletion(({ turn, body }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [{
                            name: 'wb_app_snapshot',
                            arguments: { selector: '#send_textarea' },
                        }],
                    };
                }
                if (turn === 1) {
                    const lastToolMsg = [...(body?.messages || [])].reverse().find(m => m?.role === 'tool');
                    const parsed = JSON.parse(String(lastToolMsg?.content || '{}'));
                    const matchedNode = (Array.isArray(parsed?.nodes) ? parsed.nodes : [])
                        .find(n => n?.id === 'send_textarea' || n?.tag === 'textarea');
                    capturedRef = String(matchedNode?.ref || '');
                    return {
                        toolCalls: [{
                            name: 'wb_app_interact',
                            arguments: {
                                action: 'fill',
                                ref: capturedRef,
                                value: DRAFT_TEXT,
                            },
                        }],
                    };
                }
                if (turn === 2) {
                    return {
                        toolCalls: [{
                            name: 'wb_app_capture',
                            arguments: {
                                selector: '#send_textarea',
                                marks: true,
                            },
                        }],
                    };
                }
                const toolMsgs = (body?.messages || []).filter(m => m?.role === 'tool');
                const lastTool = toolMsgs[toolMsgs.length - 1];
                try {
                    const textPart = typeof lastTool?.content === 'string'
                        ? lastTool.content
                        : (Array.isArray(lastTool?.content) ? lastTool.content.find(p => p?.type === 'text')?.text || '' : '');
                    const parsed = JSON.parse(textPart || '{}');
                    captureAttachmentPath = String(parsed?.attachment?.path || '');
                } catch { /* ignore */ }
                return {
                    text: 'Snapshotted the chat input, filled it via app_interact, and captured a marked screenshot.',
                };
            });

            await sendAskPrompt(page, 'Inspect the chat input box, fill in a draft message, and take a marked screenshot.', { switchTab: false });
            mock.clearScriptedCompletion();

            await expect(win.locator('.wb-msg-ai').last()).toContainText('captured a marked screenshot', { timeout: 30_000 });
            expect(capturedRef).toMatch(/^s\d+:e\d+$/);
            await expect(sendTextarea).toHaveValue(DRAFT_TEXT);

            // Verify a genuine JPEG screenshot file was written under _ai_attachments on disk.
            const attachmentFiles = listAiAttachments(server.dataRoot);
            expect(attachmentFiles).toHaveLength(1);
            expect(attachmentFiles[0]).toMatch(/\.jpe?g$/i);
            expect(captureAttachmentPath).toMatch(/^\/user\/images\/_ai_attachments\/.+\.jpe?g$/i);
            const jpegBytes = readFileSync(join(server.dataRoot, 'default-user', 'user', 'images', '_ai_attachments', attachmentFiles[0]));
            expect(jpegBytes.length).toBeGreaterThan(200);
            expect(jpegBytes[0]).toBe(0xff);
            expect(jpegBytes[1]).toBe(0xd8);

            // Delete the Workbench session via real UI -> uploaded JPEG must be physically deleted from disk.
            await deleteCurrentAskSession(page);
            await expect.poll(() => listAiAttachments(server.dataRoot), { timeout: 15_000 }).toEqual([]);

            await closeWorkbench(page);
            expect(trap.allUnexpected()).toEqual([]);
        } finally {
            trap.detach();
            await mock.stop();
        }
    });

    test('Journey 3: upstream context_length_exceeded overflow triggers automatic reactive compaction, retry, and expandable divider', async ({ resources, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const mock = await startMockLLM({});
        const trap = attachPageErrorTrap(page);
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'workbench',
                scenarioId: 'uwa-journey3-reactive-compaction',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker?.getContext?.()?.aiBridge?.getTabId?.())), { timeout: 15_000 }).toBe(true);

            const win = await switchWorkbenchTab(page, 'ask');

            // Turn 1: initial tool-heavy exchange to populate history blocks.
            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [{
                            name: 'wb_read',
                            arguments: { path: '/env.json', offset: 1, limit: 120 },
                        }],
                    };
                }
                return { text: 'Initial environment inspection finished: Seraphina is active.' };
            });
            await sendAskPrompt(page, 'Read /env.json and note the active session context.', { switchTab: false });
            await expect(win.locator('.wb-msg-ai').last()).toContainText('Initial environment inspection finished', { timeout: 30_000 });
            mock.clearScriptedCompletion();

            // Turn 2: first upstream request returns HTTP 400 context_length_exceeded ->
            // reactive compaction issues a tool-free summary call -> transparent retry succeeds.
            const COMPACT_SUMMARY = 'Compacted summary: /env.json confirmed Seraphina active; continue diagnostics.';
            const FINAL_REPLY = 'Completed the diagnosis cleanly after compacting earlier turns.';
            const turn2ReqStart = mock.requests.length;
            let overflowCount = 0;
            let summaryCalls = 0;

            mock.setChatCompletionFailure(({ parsed }) => {
                const hasTools = Array.isArray(parsed?.tools) && parsed.tools.length > 0;
                const payloadText = flattenMessagesText(parsed?.messages || []);
                if (hasTools && !payloadText.includes('<context_summary>')) {
                    overflowCount += 1;
                    return {
                        status: 400,
                        body: JSON.stringify({
                            error: {
                                code: 'context_length_exceeded',
                                message: 'This model\'s maximum context length is 131072 tokens.',
                            },
                        }),
                    };
                }
                return null;
            });

            mock.scriptCompletion(({ body }) => {
                const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
                const sysText = flattenMessagesText((body?.messages || []).filter(m => m?.role === 'system'));
                if (!hasTools && sysText.includes('compacting earlier conversation history')) {
                    summaryCalls += 1;
                    return { text: COMPACT_SUMMARY };
                }
                return { text: FINAL_REPLY };
            });

            // Capture browser-to-Luker request headers to verify `X-Luker-Request-Source: workbench-agent` on compaction.
            const headerCapture = startCapturingWorkbenchGenHeaders(page);
            try {
                await sendAskPrompt(page, 'Continue the follow-up diagnostic report.', { switchTab: false });
            } finally {
                headerCapture.stop();
                mock.setChatCompletionFailure(null);
                mock.clearScriptedCompletion();
            }
            const workbenchGenHeaders = headerCapture.entries;

            expect(overflowCount).toBe(1);
            expect(summaryCalls).toBe(1);

            // Verify at least one tool-free summarization request carried X-Luker-Request-Source: workbench-agent.
            const summaryClientReq = workbenchGenHeaders.find(r => !(Array.isArray(r.body?.tools) && r.body.tools.length > 0));
            expect(summaryClientReq).toBeTruthy();
            expect(summaryClientReq.source).toBe('workbench-agent');

            // Verify the retried request carried the `<context_summary>` checkpoint.
            const turn2Reqs = chatRequestsSince(mock, turn2ReqStart);
            expect(turn2Reqs.length).toBeGreaterThanOrEqual(3);
            const retriedBlob = flattenMessagesText(turn2Reqs[turn2Reqs.length - 1].body?.messages || []);
            expect(retriedBlob).toContain('<context_summary>');
            expect(retriedBlob).toContain(COMPACT_SUMMARY);

            // Verify UI renders the expandable "Context compacted" divider and final assistant reply.
            const divider = win.locator('details.wb-compact-divider').last();
            await expect(divider).toBeVisible({ timeout: 10_000 });
            await expect(divider.locator('summary')).toContainText(/Context compacted|上下文已压缩|上下文已壓縮/i);
            await divider.locator('summary').click();
            await expect(divider.locator('.wb-compact-summary')).toContainText(COMPACT_SUMMARY);
            await expect(win.locator('.wb-msg-ai').last()).toContainText(FINAL_REPLY);

            await closeWorkbench(page);
            expect(trap.pageErrors).toEqual([]);
            const unrelatedConsoleErrors = trap.unexpectedConsoleErrors.filter(
                msg => !/context_length_exceeded|status of 400|maximum context length/i.test(msg),
            );
            expect(unrelatedConsoleErrors).toEqual([]);
        } finally {
            trap.detach();
            await mock.stop();
        }
    });

    test('Journey 4: extensibility (custom tools + unified Skill Manager workbench scope), native AI toolbar buttons, and CardApp Studio', async ({ resources, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const mock = await startMockLLM({});
        const trap = attachPageErrorTrap(page);
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'workbench',
                scenarioId: 'uwa-journey4-extensibility-buttons',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            normalizeIterStudioSettings(server.dataRoot);

            writeWorldBook({
                dataRoot: server.dataRoot,
                name: WORLD_BOOK_NAME,
                entries: [{ comment: 'Beacon', key: ['beacon'], content: 'East lantern rules.' }],
            });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHAR_AVATAR,
                overrides: {
                    name: CHAR_NAME,
                    extensions: { world: WORLD_BOOK_NAME },
                },
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHAR_NAME);
            await expect.poll(() => page.evaluate(() => Boolean(window.Luker?.getContext?.()?.aiBridge?.getTabId?.())), { timeout: 15_000 }).toBe(true);

            // 1. Workbench -> Settings: verify seeded `web_search` custom tool and add a custom tool via UI.
            const win = await switchWorkbenchTab(page, 'settings');
            await expect(win.locator('[data-wb-ct-row="web_search"]')).toBeVisible({ timeout: 10_000 });

            await win.locator('[data-wb-ct-add="true"]').click();
            const ctPopup = page.locator('dialog.popup[open]').filter({ has: page.locator('.wb-ct-editor') }).last();
            await expect(ctPopup).toBeVisible({ timeout: 10_000 });
            await ctPopup.locator('[data-wb-ct-name]').fill('e2e_beacon_status');
            await ctPopup.locator('[data-wb-ct-displayname]').fill('Beacon Status');
            await ctPopup.locator('[data-wb-ct-description]').fill('Returns the current harbor beacon watch code.');

            const paramsEditor = ctPopup.locator('[data-wb-ct-parameters]');
            const bodyEditor = ctPopup.locator('[data-wb-ct-body]');
            await waitForCodeEditor(paramsEditor, { timeout: 10_000 });
            await waitForCodeEditor(bodyEditor, { timeout: 10_000 });
            await replaceCodeEditorText(page, paramsEditor, JSON.stringify({
                type: 'object',
                properties: {
                    sector: { type: 'string' },
                },
                required: ['sector'],
                additionalProperties: false,
            }, null, 2));
            await replaceCodeEditorText(page, bodyEditor, 'return { ok: true, sector: String(args.sector || ""), signal: "GREEN-BEACON-7" };');
            await ctPopup.locator('.popup-button-ok').click();
            await expect(ctPopup).toBeHidden({ timeout: 10_000 });
            await expect(win.locator('[data-wb-ct-row="e2e_beacon_status"]')).toBeVisible({ timeout: 10_000 });

            // 2. Click "Manage skills..." -> single unified Skill Manager opens filtered to `workbench` scope with 4 bundled skills.
            await win.locator('[data-wb-manage-skills="true"]').click();
            const skillManager = page.locator('dialog.popup[open]').filter({ has: page.locator('.luker_skill_manager') }).last();
            await expect(skillManager).toBeVisible({ timeout: 15_000 });
            await expect(skillManager.locator('[data-skill-filter]')).toHaveValue('workbench', { timeout: 10_000 });

            const skillNames = await skillManager.locator('.luker_skill_row').evaluateAll(
                rows => rows.map(r => r.getAttribute('data-skill-name')).sort(),
            );
            expect(skillNames).toEqual(EXPECTED_BUNDLED_WORKBENCH_SKILLS);

            // Edit `luker-troubleshooting` via the real Skill Editor popup and verify save persists.
            const SKILL_EDIT_MARKER = 'CUSTOM_E2E_TROUBLESHOOT_RULE_99';
            const SKILL_DESC_MARKER = 'Diagnose Luker issues with custom e2e beacon checklist.';
            const targetRow = skillManager.locator('.luker_skill_row[data-skill-name="luker-troubleshooting"]').first();
            await targetRow.locator('[data-skill-action="edit"]').click();

            const skillEditor = page.locator('dialog.popup[open]').filter({ has: page.locator('.luker_skill_editor_pane') }).last();
            await expect(skillEditor).toBeVisible({ timeout: 15_000 });
            const skillCm = skillEditor.locator('[data-editor-code]');
            await waitForCodeEditor(skillCm, { timeout: 10_000 });
            const origSkillText = await readCodeEditorText(skillCm);
            expect(origSkillText).toContain('name: luker-troubleshooting');
            const updatedSkillText = origSkillText
                .replace(/^description:.*$/m, `description: ${SKILL_DESC_MARKER}`)
                + `\n\n## Custom E2E Checklist\n- ${SKILL_EDIT_MARKER}\n`;
            await replaceCodeEditorText(page, skillCm, updatedSkillText);

            const saveSkillRes = page.waitForResponse(
                res => res.url().includes('/api/skills/workbench/luker-troubleshooting/file/write') && res.request().method() === 'POST' && res.ok(),
                { timeout: 15_000 },
            );
            await skillEditor.locator('[data-editor-save]').click();
            await saveSkillRes;

            // Close Skill Editor and Skill Manager popups.
            await skillEditor.locator('.popup-button-ok').click();
            await expect(skillEditor).toBeHidden({ timeout: 10_000 });
            await skillManager.locator('.popup-button-ok').click();
            await expect(skillManager).toBeHidden({ timeout: 10_000 });

            // 3. Switch to AI Assistant: invoke custom tool + wb_read on the edited skill, verify `<available_skills>` sees the user's edit.
            const reqStart = mock.requests.length;
            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [
                            { name: 'e2e_beacon_status', arguments: { sector: 'north-archipelago' } },
                            { name: 'wb_read', arguments: { path: '/skills/workbench/luker-troubleshooting/SKILL.md', offset: 1, limit: 300 } },
                        ],
                    };
                }
                return { text: 'Beacon status GREEN-BEACON-7 confirmed and updated troubleshooting skill read.' };
            });

            await sendAskPrompt(page, 'Check beacon status and inspect our updated troubleshooting skill.');
            mock.clearScriptedCompletion();

            await expect(win.locator('.wb-msg-ai').last()).toContainText('GREEN-BEACON-7 confirmed', { timeout: 30_000 });

            const askReqs = chatRequestsSince(mock, reqStart);
            expect(askReqs.length).toBeGreaterThanOrEqual(2);
            const firstToolNames = (askReqs[0].body?.tools || []).map(t => String(t?.function?.name || ''));
            expect(firstToolNames).toEqual(expect.arrayContaining(['web_search', 'e2e_beacon_status']));

            const firstSystemPrompt = flattenMessagesText((askReqs[0].body?.messages || []).filter(m => m?.role === 'system'));
            expect(firstSystemPrompt).toContain('<available_skills>');
            expect(firstSystemPrompt).toContain(SKILL_DESC_MARKER);

            const secondMessagesBlob = flattenMessagesText(askReqs[1].body?.messages || []);
            expect(secondMessagesBlob).toContain('GREEN-BEACON-7');
            expect(secondMessagesBlob).toContain('north-archipelago');
            expect(secondMessagesBlob).toContain(SKILL_EDIT_MARKER);

            await closeWorkbench(page);

            // 4. Native AI toolbar buttons: Character Card, World Info, and OpenAI Preset Manager.
            await openCharacterEditPanel(page);
            await openWorkbench(page, { via: 'card-ai-button' });
            await expect(workbenchWindow(page).locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/);
            await closeWorkbench(page);
            await closeAnyOpenTopSettingsDrawer(page);

            await openWorldInfoDrawer(page);
            await selectWorldBook(page, WORLD_BOOK_NAME);
            await openWorkbench(page, { via: 'world-ai-button' });
            await expect(workbenchWindow(page).locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/);
            await expect(workbenchWindow(page).locator('.wb-chat .wb-input')).toHaveValue(new RegExp(WORLD_BOOK_NAME));
            await closeWorkbench(page);
            await closeAnyOpenTopSettingsDrawer(page);

            await ensureOaiDrawerOpen(page);
            await openWorkbench(page, { via: 'preset-ai-button' });
            await expect(workbenchWindow(page).locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/);
            await closeWorkbench(page);
            await closeAnyOpenTopSettingsDrawer(page);

            // 5. CardApp Studio opens cleanly from `card-app` settings card.
            await openCardAppStudio(page);
            await expect(page.locator('#card-app-studio-left')).toBeVisible({ timeout: 15_000 });
            await page.locator('#card-app-studio-left [data-studio-action="close"]').click();
            await expect(page.locator('#card-app-studio-left')).toBeHidden({ timeout: 10_000 });

            expect(trap.allUnexpected()).toEqual([]);
        } finally {
            trap.detach();
            await mock.stop();
        }
    });

    test('Journey 5: lazy collapsed Ask traces/diffs, long-session pagination, and inline/batch session deletion across AI Assistant, Image Studio, and CardApp Studio', async ({ resources, page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const trap = attachPageErrorTrap(page);
        try {
            const server = await startServer({
                scope: resources,
                batchKey: 'workbench',
                scenarioId: 'uwa-journey5-perf-and-batch-delete',
                extraConfig: { storage: { mode: 'fs' } },
            });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            normalizeIterStudioSettings(server.dataRoot);

            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: CHAR_AVATAR,
                name: CHAR_NAME,
                description: INITIAL_DESCRIPTION,
                firstMes: 'Charts ready.',
                cardApp: { enabled: false, entry: 'index.js' },
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, CHAR_NAME);

            // 1. Import 4 AI Assistant sessions (including a 30-message long session with tool traces & diffs).
            const win = await openWorkbench(page);
            await switchWorkbenchTab(page, 'ask');

            const longTurns = [];
            for (let pair = 1; pair <= 14; pair += 1) {
                longTurns.push(
                    { role: 'user', text: `Historical beacon question #${pair}`, at: 1700000000000 + pair * 2000 },
                    { role: 'ai', status: 'completed', answer: `Historical beacon answer #${pair}`, at: 1700000001000 + pair * 2000 },
                );
            }
            longTurns.push(
                { role: 'user', text: 'Historical beacon question #15 with heavy trace', at: 1700000040000 },
                {
                    role: 'ai',
                    turnId: 'turn_e2e_lazy_15',
                    status: 'completed',
                    answer: 'Final diagnosis #15 ready.',
                    reads: [{ name: 'wb_read', args: { path: '/env.json' }, chars: 512 }],
                    toolMessages: [
                        {
                            role: 'assistant',
                            content: '',
                            tool_calls: [{ id: 'tc_lazy_1', type: 'function', function: { name: 'wb_read', arguments: '{"path":"/env.json"}' } }],
                        },
                        {
                            role: 'tool',
                            tool_call_id: 'tc_lazy_1',
                            content: 'LAZY_TRACE_PAYLOAD_MARKER_771',
                        },
                    ],
                    changes: [{
                        action: 'modify',
                        resourceId: 'char:ash',
                        label: 'Ash description',
                        path: '/character/current/card.json',
                        unifiedDiff: '--- a/card.json\n+++ b/card.json\n@@ -1,2 +1,2 @@\n-OLD_LAZY_DIFF_LINE\n+NEW_LAZY_DIFF_LINE_882',
                    }],
                    at: 1700000041000,
                },
            );

            const askArchiveJson = JSON.stringify({
                format: 'luker-chat-sessions',
                version: 1,
                kind: 'workbench-ask',
                exportedAt: new Date().toISOString(),
                sessions: [
                    { id: 'imp_long', kind: 'ask', title: 'Long Beacon Investigation', turns: longTurns, updatedAt: 1700000090000 },
                    { id: 'imp_heavy', kind: 'ask', title: 'Unopened Heavy Log Session', turns: [{ role: 'user', text: 'Heavy' }], updatedAt: 1700000080000 },
                    { id: 'imp_stale_1', kind: 'ask', title: 'Stale Draft Alpha', turns: [{ role: 'user', text: 'Draft 1' }], updatedAt: 1700000070000 },
                    { id: 'imp_stale_2', kind: 'ask', title: 'Stale Draft Beta', turns: [{ role: 'user', text: 'Draft 2' }], updatedAt: 1700000060000 },
                ],
            });

            await win.locator('input[data-wb-ask-import-file]').setInputFiles({
                name: 'ask-sessions.json',
                mimeType: 'application/json',
                buffer: Buffer.from(askArchiveJson, 'utf8'),
            });

            // Verify initial pagination: 30 total turns -> last 24 rendered, 6 hidden behind `.wb-earlier-bar`.
            await expect(win.locator('.wb-msg-ai').last()).toContainText('Final diagnosis #15 ready.', { timeout: 15_000 });
            await expect(win.locator('.wb-chat-body > .wb-msg-turn, .wb-chat-body > .wb-msg-ai')).toHaveCount(24);
            const earlierBar = win.locator('.wb-earlier-bar');
            await expect(earlierBar).toBeVisible();
            await expect(earlierBar).toHaveAttribute('data-hidden-turns', '6');

            // Verify collapsed tool trace & diff item do NOT mount inner <pre> DOM until expanded, and unmount on collapse.
            const latestAi = win.locator('.wb-msg-ai').last();
            const traceDetails = latestAi.locator('details.wb-saved-trace').first();
            const diffDetails = latestAi.locator('details.wb-diff-item').first();
            await expect(traceDetails).toBeVisible();
            await expect(diffDetails).toBeVisible();
            await expect(traceDetails.locator('.wb-saved-trace-pre')).toHaveCount(0);
            await expect(diffDetails.locator('.wb-diff-pre')).toHaveCount(0);

            await traceDetails.locator('> summary').click();
            await expect(traceDetails.locator('.wb-saved-trace-pre.is-result')).toContainText('LAZY_TRACE_PAYLOAD_MARKER_771');
            await diffDetails.locator('> summary').click();
            await expect(diffDetails.locator('.wb-diff-pre')).toContainText('NEW_LAZY_DIFF_LINE_882');

            await traceDetails.locator('> summary').click();
            await expect(traceDetails.locator('.wb-saved-trace-pre')).toHaveCount(0);
            await diffDetails.locator('> summary').click();
            await expect(diffDetails.locator('.wb-diff-pre')).toHaveCount(0);

            // Expand the remaining 6 earlier messages on demand.
            await earlierBar.locator('[data-wb-ask-load-earlier="step"]').click();
            await expect(win.locator('.wb-chat-body > .wb-msg-turn, .wb-chat-body > .wb-msg-ai')).toHaveCount(30);
            await expect(win.locator('.wb-earlier-bar')).toHaveCount(0);
            await expect(win.locator('.wb-msg-turn').first()).toContainText('Historical beacon question #1');

            // 2. Delete "Unopened Heavy Log Session" directly from the dropdown WITHOUT opening/switching into it.
            const histWrapper = win.locator('.wb-chat-hist').first();
            let panel = await openLukerSelect(page, histWrapper);
            const heavyRow = panel.locator('.luker-select-option', { hasText: 'Unopened Heavy Log Session' }).first();
            await expect(heavyRow).toBeVisible();
            await heavyRow.locator('.luker-select-option__delete').click();

            let confirmDlg = page.getByRole('alertdialog').last();
            await expect(confirmDlg).toBeVisible({ timeout: 10_000 });
            await confirmDlg.getByRole('button', { name: /^(Delete|删除|刪除)$/i }).first().click();
            await expect(confirmDlg).toBeHidden({ timeout: 10_000 });

            // Active long session remains untouched while the unopened session is gone from options.
            await expect(win.locator('.wb-msg-ai').last()).toContainText('Final diagnosis #15 ready.');
            await expect.poll(async () => {
                return histWrapper.locator('select option').evaluateAll(opts => opts.map(o => o.textContent || ''));
            }).not.toEqual(expect.arrayContaining([expect.stringContaining('Unopened Heavy Log Session')]));

            // 3. Multi-select batch delete "Stale Draft Alpha" and "Stale Draft Beta" from the dropdown.
            panel = await openLukerSelect(page, histWrapper);
            await panel.locator('.luker-select-option', { hasText: 'Stale Draft Alpha' }).first().locator('.luker-select-option__checkbox').click();
            await panel.locator('.luker-select-option', { hasText: 'Stale Draft Beta' }).first().locator('.luker-select-option__checkbox').click();
            const askBulkBar = panel.locator('.luker-select-bulk-toolbar');
            await expect(askBulkBar).toBeVisible();
            await expect(askBulkBar.locator('.luker-select-bulk-toolbar__count')).toContainText('2');
            await askBulkBar.locator('.luker-select-bulk-toolbar__delete').click();

            confirmDlg = page.getByRole('alertdialog').last();
            await expect(confirmDlg).toBeVisible({ timeout: 10_000 });
            await confirmDlg.getByRole('button', { name: /^(Delete|删除|刪除)$/i }).first().click();
            await expect(confirmDlg).toBeHidden({ timeout: 10_000 });

            await expect.poll(async () => {
                const labels = await histWrapper.locator('select option').evaluateAll(opts => opts.map(o => o.textContent || ''));
                return labels.some(l => l.includes('Stale Draft'));
            }).toBe(false);

            // 4. Image Studio: enable Image Generation via real UI toggle, open Studio, import 3 sessions, and batch-delete 2 selected sessions.
            const sdCard = await openExtensionSettingsCard(page, 'stable-diffusion');
            await setExtensionSettingMaster(sdCard, true);
            await switchWorkbenchTab(page, 'ws:sd');
            const sdLens = win.locator('[data-sd-view="studio"]').first();
            await expect(sdLens).toBeVisible({ timeout: 15_000 });
            const sdArchiveJson = JSON.stringify({
                format: 'luker-chat-sessions',
                version: 1,
                kind: 'sd-studio',
                exportedAt: new Date().toISOString(),
                sessions: [
                    { id: 'sd_1', title: 'Harbor Dawn Sketch', messages: [{ role: 'user', content: 'Dawn' }], images: [] },
                    { id: 'sd_2', title: 'Stormy Reef Study', messages: [{ role: 'user', content: 'Reef' }], images: [] },
                    { id: 'sd_3', title: 'Lantern Keep KeepMe', messages: [{ role: 'user', content: 'Keep' }], images: [] },
                ],
            });
            await sdLens.locator('input[data-sd-role="studio-import-file"]').setInputFiles({
                name: 'sd-sessions.json',
                mimeType: 'application/json',
                buffer: Buffer.from(sdArchiveJson, 'utf8'),
            });
            await expect(sdLens.locator('.sdlens-session-item')).toHaveCount(3, { timeout: 15_000 });

            await sdLens.locator('.sdlens-session-item', { hasText: 'Harbor Dawn Sketch' }).locator('input.sdlens-session-check').click({ timeout: 10_000 });
            await sdLens.locator('.sdlens-session-item', { hasText: 'Stormy Reef Study' }).locator('input.sdlens-session-check').click({ timeout: 10_000 });
            const sdBulkBar = sdLens.locator('[data-sd-role="studio-bulk-bar"]');
            await expect(sdBulkBar).toBeVisible({ timeout: 10_000 });
            await sdBulkBar.getByRole('button', { name: /^(Delete|删除|刪除)$/i }).click({ timeout: 10_000 });

            confirmDlg = page.getByRole('alertdialog').last();
            await expect(confirmDlg).toBeVisible({ timeout: 10_000 });
            await confirmDlg.getByRole('button', { name: /^(Delete|删除|刪除)$/i }).first().click({ timeout: 10_000 });
            await expect(confirmDlg).toBeHidden({ timeout: 10_000 });

            await expect(sdLens.locator('.sdlens-session-item')).toHaveCount(1);
            await expect(sdLens.locator('.sdlens-session-item').first()).toContainText('Lantern Keep KeepMe');

            // 5. CardApp Studio: import 3 sessions and batch-delete 2 selected sessions.
            await openCardAppStudio(page);
            const studioLeft = page.locator('#card-app-studio-left');
            await expect(studioLeft).toBeVisible({ timeout: 15_000 });
            await studioLeft.locator('[data-studio-action="sessions-toggle"]').click({ timeout: 10_000 });
            await expect(studioLeft.locator('[data-studio-sessions]')).toBeVisible({ timeout: 10_000 });

            const cardAppArchiveJson = JSON.stringify({
                format: 'luker-chat-sessions',
                version: 1,
                kind: 'cardapp-studio',
                exportedAt: new Date().toISOString(),
                sessions: [
                    { id: 'ca_1', summary: 'Compass Widget Draft', messages: [{ role: 'user', content: 'CompassWidget' }], updatedAt: 1700000030000 },
                    { id: 'ca_2', summary: 'Tide Gauge Draft', messages: [{ role: 'user', content: 'TideGauge' }], updatedAt: 1700000020000 },
                    { id: 'ca_3', summary: 'Astrolabe Final KeepMe', messages: [{ role: 'user', content: 'AstrolabeKeepMe' }], updatedAt: 1700000010000 },
                ],
            });
            await studioLeft.locator('input[data-studio-import-input]').setInputFiles({
                name: 'cardapp-sessions.json',
                mimeType: 'application/json',
                buffer: Buffer.from(cardAppArchiveJson, 'utf8'),
            });
            await expect(studioLeft.locator('.card-app-studio-session-item')).toHaveCount(3, { timeout: 15_000 });

            await studioLeft.locator('.card-app-studio-session-item', { hasText: 'Compass Widget Draft' }).locator('input.card-app-studio-session-check').click({ timeout: 10_000 });
            await studioLeft.locator('.card-app-studio-session-item', { hasText: 'Tide Gauge Draft' }).locator('input.card-app-studio-session-check').click({ timeout: 10_000 });
            const caBulkBar = studioLeft.locator('[data-studio-sessions-bulk]');
            await expect(caBulkBar).toBeVisible({ timeout: 10_000 });
            await caBulkBar.locator('[data-studio-action="delete-selected-sessions"]').click({ timeout: 10_000 });

            const nativePopupOk = page.locator('dialog.popup[open] .popup-button-ok').last();
            await expect(nativePopupOk).toBeVisible({ timeout: 10_000 });
            await nativePopupOk.click({ timeout: 10_000 });

            await expect(studioLeft.locator('.card-app-studio-session-item')).toHaveCount(1, { timeout: 10_000 });
            await expect(studioLeft.locator('.card-app-studio-session-item').first()).toContainText('Astrolabe Final KeepMe');

            await studioLeft.locator('[data-studio-action="close"]').click();
            await expect(studioLeft).toBeHidden({ timeout: 10_000 });

            expect(trap.allUnexpected()).toEqual([]);
        } finally {
            trap.detach();
        }
    });
});
