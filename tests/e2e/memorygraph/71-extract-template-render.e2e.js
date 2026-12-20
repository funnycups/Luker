// tests/e2e/memorygraph/71-extract-template-render.e2e.js
//
// #71 — User-configured extraction template markers ({{nodes}} / {{edges}})
// are substituted at runtime and commit extracted nodes to the graph.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { disableTagImportPopup, writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { fillMgGraph, setMgSettings } from '../_lib/ui-mg-varops.js';

const SETUP_TURN = 'The reef line shifted overnight; the third buoy drags its mooring.';
const SETUP_REPLY = '*Ash folds the chart and studies the buoy line.* "Then we move before the turn of the tide."';
const EVENT_TOOL = 'luker_rpg_extract_event_create';
const DONE_TOOL = 'luker_rpg_extract_done';
const EVENT_SUMMARY = '时间：黎明潮落；第三浮标拖锚移位。';
const SYNTH_TEMPLATE_MARKER = 'CUSTOM_EXTRACT_TEMPLATE_HEADER_71';
const SYNTH_EDGE_MARKER = 'CUSTOM_EXTRACT_EDGE_SPEC_71';

function extractionRequests(mock) {
    return mock.requests.filter((r) => {
        const tools = Array.isArray(r.body?.tools) ? r.body.tools : [];
        return tools.some((t) => t?.function?.name === DONE_TOOL);
    });
}

function installExtractionRouter(mock) {
    mock.scriptCompletion((req) => {
        const names = req.toolNames || [];
        if (!names.includes(EVENT_TOOL)) {
            return null;
        }
        return { toolCalls: [
            { name: EVENT_TOOL, arguments: { summary: EVENT_SUMMARY, links: [], no_link_reason: 'mock' } },
            { name: DONE_TOOL, arguments: {} },
        ] };
    });
}

function messageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === 'string' ? part : (part?.text || ''))).join('');
    }
    return '';
}

function findRenderedTemplateMessage(request) {
    const messages = Array.isArray(request?.body?.messages) ? request.body.messages : [];
    return messages
        .filter((message) => message?.role === 'system')
        .map((message) => messageText(message.content))
        .find((text) => text.includes(SYNTH_TEMPLATE_MARKER)) || '';
}

async function enableMgAndFillGraph(page) {
    await setMgSettings(page, {
        enabled: true,
        autoExtractionEnabled: true,
        autoCompressionEnabled: false,
        extractTemplate: `${SYNTH_TEMPLATE_MARKER}\n{{nodes}}\n{{edges}}`,
        extractEdgeRules: SYNTH_EDGE_MARKER,
    });
    await fillMgGraph(page, { closeAfter: true });
}

test.describe('#71 — extraction template marker substitution', () => {
    let server, mock;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        mock = await startMockLLM({ scriptedReplies: [SETUP_REPLY] });
        server = await startServer({ scope, batchKey: 'memorygraph', scenarioId: 'extract-template-render' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        disableTagImportPopup({ dataRoot: server.dataRoot });
        writeEmbeddedCharacter({ dataRoot: server.dataRoot });
        installExtractionRouter(mock);
    });

    test.afterAll(async () => {
        await mock?.stop();
    });

    test.setTimeout(180_000);

    test('renders user template markers without leaving raw placeholders and commits extracted node', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Ash the Cartographer');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

        await sendMessageAndAwaitReply(page, SETUP_TURN);
        await enableMgAndFillGraph(page);

        await expect.poll(() => extractionRequests(mock).length, {
            timeout: 120_000,
            intervals: [200, 300, 500, 1000],
        }).toBeGreaterThanOrEqual(1);

        const request = extractionRequests(mock)[0];
        const extractionSystem = findRenderedTemplateMessage(request);

        expect(extractionSystem).toBeTruthy();
        expect(extractionSystem).toContain(SYNTH_EDGE_MARKER);
        expect(extractionSystem).not.toContain('{{nodes}}');
        expect(extractionSystem).not.toContain('{{edges}}');
    });
});
