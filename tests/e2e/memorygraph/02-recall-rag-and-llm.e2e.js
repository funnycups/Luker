// tests/e2e/memorygraph/02-recall-rag-and-llm.e2e.js
//
// Consolidated Memory Graph recall coverage: vector index rebuild, read API
// search, RAG vector-only recall, RAG query rewrite, LLM route+finalize
// recall, and Stop cancellation of in-flight recall.

import { test, expect } from '../../harness/playwright.js';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    bootstrapVectorsBackend,
    markOnboarded,
} from '../_lib/fixtures.js';
import { disableTagImportPopup, writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { closeWorkbench } from '../_lib/ui-workbench.js';
import {
    importMgGraph,
    openMemoryWorkspace,
    rebuildMgVectors,
    setMgSettings,
} from '../_lib/ui-mg-varops.js';
import {
    ROUTE_TOOL,
    FINALIZE_TOOL,
    RECALL_SEED_RECORDS,
    RECALL_CANCELLED_STATUS,
    toolNamesOf,
    chatCompletionRecords,
    recordsWithTool,
    writeSeedGraphFile,
    readMemoryGraphState,
    memoryGraphStatus,
} from './_runner-helpers.js';

test.describe('Memory Graph — vector rebuild, read API search, RAG recall, and LLM recall', () => {
    test('vector-index rebuild via real button ranks each seeded node first for its paraphrased query', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const SEED_RECORDS = [
            {
                type: 'event',
                title: 'Summary 1',
                fields: {
                    summary: 'Cliff-path watch at dusk: the brass signal lantern was trimmed and lit before tide-rise. Ash and the user walked the headland together and confirmed three rhythmic flashes per minute as the harbor protocol.',
                },
                query: 'Tell me about the brass signal lantern that was trimmed at dusk on the cliff-path watch.',
                idHint: 'cliff-lantern',
            },
            {
                type: 'character_sheet',
                title: 'Seraphina the cartographer',
                fields: {
                    title: 'Seraphina the cartographer',
                    aliases: 'Sera',
                    identity: 'Wind-bitten Bryn coastal cartographer in her early thirties. Maps reef shifts nightly with a brass spyglass that once belonged to her mother.',
                    traits: 'Observant, dry-witted, patient.',
                    goal: 'Chart the reef before the great surge season returns.',
                },
                query: 'Describe Seraphina the wind-bitten cartographer who maps the Bryn reef nightly.',
                idHint: 'seraphina',
            },
            {
                type: 'location_state',
                title: 'Bryn headland watchpost',
                fields: {
                    title: 'Bryn headland watchpost',
                    state: 'Active nighttime post: brass spyglass on the rail, tidal charts pinned, signal lantern trimmed.',
                    controller: 'Seraphina',
                    resources: 'brass spyglass, tidal charts, spare oil flask, signal lantern',
                },
                query: 'Where on the Bryn headland is the spare oil flask kept along with the tidal charts?',
                idHint: 'headland-watchpost',
            },
            {
                type: 'event',
                title: 'Summary 2',
                fields: {
                    summary: 'Salt-mark drifters were sighted moving north by skiff along the channel after midnight. The drifters never light fires inland and refused the cliffside relocation after the great surge.',
                },
                query: 'What were the salt-mark drifters doing in their skiff after midnight along the northern channel?',
                idHint: 'drifters-skiff',
            },
        ];

        const mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 5 }, (_, i) =>
                `*Seraphina folds the chart and meets your eyes.* "Acknowledged. Note ${i + 1} recorded."`,
            ),
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'vector-rebuild' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            bootstrapVectorsBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const importPath = await writeSeedGraphFile(resources, SEED_RECORDS, 'mg-vec');

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true, autoExtractionEnabled: true }, { closeAfter: true });

            for (const t of [
                'I walked the cliff path. The wind is cold but the lantern holds.',
                'The drifters were silent tonight. I think they passed north.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });
            await page.waitForTimeout(500);

            const embedsBeforeRebuild = mock.requests.filter(r => r.url.includes('/embeddings')).length;
            await rebuildMgVectors(page);
            const embedsAfterRebuild = mock.requests.filter(r => r.url.includes('/embeddings')).length;
            expect(embedsAfterRebuild - embedsBeforeRebuild, 'mock should have received /embeddings requests during rebuild').toBeGreaterThan(0);

            const idsByHint = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                if (!session) return {};
                const cands = session.listVisibleCandidates({});
                const map = {};
                for (const c of cands) map[c.title] = c.id;
                return map;
            });

            const titleByHint = {
                'cliff-lantern': 'Summary 1',
                'seraphina': 'Seraphina the cartographer',
                'headland-watchpost': 'Bryn headland watchpost',
                'drifters-skiff': 'Summary 2',
            };

            for (const rec of SEED_RECORDS) {
                const expectedTitle = titleByHint[rec.idHint];
                const expectedId = idsByHint[expectedTitle];
                expect(expectedId, `seeded node "${expectedTitle}" should be visible after import`).toBeTruthy();
                const hits = await page.evaluate(async ({ query }) => {
                    const ctx = window.Luker.getContext();
                    const mg = ctx.getExtensionApi?.('memory-graph');
                    const session = await mg?.openSession?.(ctx);
                    if (!session) return [];
                    const results = await session.vectorSearch({ query, k: 5 });
                    return results.map(r => ({ id: r.id, title: r.title, score: r.score }));
                }, { query: rec.query });
                expect(hits.length, `expected at least one vectorSearch hit for "${rec.idHint}"`).toBeGreaterThan(0);
                expect(
                    hits[0].id,
                    `top hit for "${rec.idHint}" should be the seeded node; got ${JSON.stringify(hits.slice(0, 3))}`,
                ).toBe(expectedId);
            }
        } finally {
            await mock?.stop();
        }
    });

    test('seeded corpus surfaces in Layer-1 candidate listing, type filtering, and keyword search', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Seraphina folds the chart and meets your eyes.* "The lantern will hold."',
                '*She traces a line on the chart.* "North of the gull rocks."',
                '*Seraphina exhales slowly.* "The drifters know the channel."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'read-api-search' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            bootstrapVectorsBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const tmpDir = (await resources.directory('mg-search')).path;
            const importPath = resolve(tmpDir, 'corpus.json');
            const nodes = {};
            const add = (i, type, title, fields) => {
                nodes[`n_${i}`] = {
                    id: `n_${i}`, type, level: 'semantic',
                    title, parentId: '', childrenIds: [], fields, seqTo: i,
                };
            };
            add(1, 'event', 'Summary 1', { summary: '时间：黄昏；user 与 Seraphina 在 Bryn 断崖点亮信号灯；夜风偏南。' });
            add(2, 'event', 'Summary 2', { summary: '时间：第一夜中段；礁石回响变得迟缓；标记可能的涌动征兆。' });
            add(3, 'event', 'Summary 3', { summary: '时间：第二夜；user 在海图官小屋外看到三艘盐礁漂泊者的轻舟。' });
            add(4, 'event', 'Summary 4', { summary: '时间：第三幕；user 决定推迟换岗；保留断崖夜哨直至天明。' });
            add(5, 'character_sheet', 'Seraphina', {
                title: 'Seraphina',
                aliases: '海图官 Sera; 灯塔守备',
                identity: 'Bryn 断崖的常驻海图官；前盐礁灯塔守备。',
                traits: '冷静、寡言、对夜风极敏感。',
            });
            add(6, 'character_sheet', 'Maren the boatwright', {
                title: 'Maren the boatwright',
                aliases: '老枫 Maren',
                identity: 'Bryn 港的轻舟修造匠；负责盐礁漂泊者的船骨维护。',
                traits: '务实、爱讲冷笑话。',
            });
            add(7, 'character_sheet', 'Oleas the keeper', {
                title: 'Oleas the keeper',
                aliases: '守灯人 Oleas; 老守',
                identity: '盐礁灯塔的退役守备；如今住在断崖南侧的木屋。',
                traits: '沉默、记忆力极佳。',
            });
            add(8, 'location_state', 'Bryn headland watchpost', {
                title: 'Bryn headland watchpost',
                aliases: '断崖夜哨点',
                controller: 'Seraphina',
                state: '夜间执勤；信号灯刚修剪过；备用油壶在手边。',
                resources: '黄铜望远镜、备用油壶、潮汐图。',
            });
            add(9, 'location_state', 'Salt-reef lighthouse ruin', {
                title: 'Salt-reef lighthouse ruin',
                aliases: '盐礁灯塔遗迹',
                controller: '',
                state: '部分塌陷；高潮时通道被海水切断。',
                resources: '一架尚能转动的旧灯具机芯。',
            });
            add(10, 'location_state', 'Drifter skiff anchorage', {
                title: 'Drifter skiff anchorage',
                aliases: '漂泊者锚泊',
                controller: '',
                state: '隐蔽小湾；只在落潮时可见。',
                resources: '三处隐蔽缆桩。',
            });
            writeFileSync(importPath, JSON.stringify({
                version: 2,
                nodeSeq: 10,
                seqCounter: 10,
                appliedSeqTo: 10,
                loggedSeqTo: 10,
                nodes,
                edges: [],
            }, null, 2));

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true, autoExtractionEnabled: true }, { closeAfter: true });

            await sendMessageAndAwaitReply(page, 'The first watch begins. The lantern is steady.');
            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });
            await page.waitForTimeout(500);

            const visible = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                if (!session) return [];
                return session.listVisibleCandidates({}).map(n => ({ title: n.title, type: n.type }));
            });
            expect(visible.length, 'all 10 imported nodes should be visible to recall').toBeGreaterThanOrEqual(10);

            const titles = visible.map(v => v.title).sort();
            expect(titles).toEqual(expect.arrayContaining([
                'Seraphina',
                'Maren the boatwright',
                'Oleas the keeper',
                'Bryn headland watchpost',
                'Salt-reef lighthouse ruin',
                'Drifter skiff anchorage',
            ]));

            const characters = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                const items = session ? session.listVisibleCandidates({ types: ['character_sheet'] }) : [];
                return items.map(n => n.title).sort();
            });
            expect(characters).toEqual(['Maren the boatwright', 'Oleas the keeper', 'Seraphina']);

            const kwHits = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                const results = session ? await session.keywordSearch({ query: 'drifter', k: 5 }) : [];
                return results.map(n => ({ title: n.title, type: n.type }));
            });
            expect(kwHits.length, 'keywordSearch("drifter") should return at least one hit').toBeGreaterThan(0);
            const driftTopMatchesAnchor = kwHits.some(h => /Drifter|drifter|漂泊/.test(h.title));
            expect(driftTopMatchesAnchor, `expected one of the hits to be the drifter anchorage; saw ${JSON.stringify(kwHits)}`).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('RAG recall (vector only) reaches the seeded graph via real chat send', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const SEED_RECORDS = [
            {
                type: 'event',
                title: 'Summary 1',
                fields: {
                    summary: 'Cliff-path watch at dusk: the brass signal lantern was trimmed and lit before tide-rise.',
                },
            },
            {
                type: 'character_sheet',
                title: 'Seraphina the cartographer',
                fields: {
                    title: 'Seraphina the cartographer',
                    aliases: 'Sera',
                    identity: 'Wind-bitten Bryn coastal cartographer in her early thirties.',
                    traits: 'Observant, dry-witted, patient.',
                },
            },
            {
                type: 'location_state',
                title: 'Bryn headland watchpost',
                fields: {
                    title: 'Bryn headland watchpost',
                    state: 'Active nighttime post: brass spyglass on the rail, tidal charts pinned.',
                    controller: 'Seraphina',
                },
            },
            {
                type: 'event',
                title: 'Summary 2',
                fields: {
                    summary: 'Salt-mark drifters were sighted moving north by skiff along the channel after midnight.',
                },
            },
        ];

        const mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 5 }, (_, i) =>
                `*Seraphina nods.* "Acknowledged. Note ${i + 1} recorded."`),
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'rag-vector-only' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            bootstrapVectorsBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const importPath = await writeSeedGraphFile(resources, SEED_RECORDS, 'mg-rag');

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, {
                enabled: true,
                autoExtractionEnabled: false,
                recallMethod: 'rag',
            }, { closeAfter: true });

            await sendMessageAndAwaitReply(page, 'I walked the cliff path. The wind is cold but the lantern holds.');
            await sendMessageAndAwaitReply(page, 'The drifters were silent tonight. I think they passed north.');

            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });
            await page.waitForTimeout(500);

            const embedsBeforeRebuild = mock.requests.filter(r => r.url.includes('/embeddings')).length;
            await rebuildMgVectors(page);
            const embedsAfterRebuild = mock.requests.filter(r => r.url.includes('/embeddings')).length;
            expect(embedsAfterRebuild - embedsBeforeRebuild, 'mock should have received /embeddings requests during rebuild').toBeGreaterThan(0);

            await sendMessageAndAwaitReply(
                page,
                'Tell me about the brass signal lantern that was trimmed at dusk on the cliff-path watch.',
            );

            const trace = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const main = await import('/scripts/extensions/memory-graph/main.js');
                const store = await main.ensureMemoryStoreLoaded(ctx);
                return store?.lastRecallTrace || [];
            });

            const ragSteps = trace.filter(t => t.step === 'rag_recall');
            expect(ragSteps.length, `expected at least one rag_recall trace step, got ${JSON.stringify(trace)}`).toBeGreaterThan(0);
            const selected = ragSteps[0]?.selected_ids || [];
            expect(
                selected.length,
                `rag_recall should select at least one seeded node — full trace: ${JSON.stringify(ragSteps[0])}`,
            ).toBeGreaterThan(0);
            const seededIds = new Set(['n_1', 'n_2', 'n_3', 'n_4']);
            const seededHits = selected.filter(id => seededIds.has(id));
            expect(
                seededHits.length,
                `expected at least one seeded node (n_1..n_4) in selected_ids, saw ${JSON.stringify(selected)}`,
            ).toBeGreaterThan(0);

            expect(ragSteps[0]?.method).toBe('rag');
            expect(ragSteps[0]?.meta?.rewriteApplied).toBe(false);
            expect(ragSteps[0]?.meta?.rerankApplied).toBe(false);
            expect(ragSteps[0]?.meta?.vectorHits).toBeGreaterThan(0);
        } finally {
            await mock?.stop();
        }
    });

    test('RAG recall with query rewrite consumes rewrite tool-call and embeds rewritten query', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const REWRITE_TARGET = 'brass signal lantern trimmed at dusk cliff-path watch';
        const SEED_RECORDS = [
            {
                type: 'event',
                title: 'Summary 1',
                fields: {
                    summary: 'Cliff-path watch at dusk: the brass signal lantern was trimmed and lit before tide-rise.',
                },
            },
            {
                type: 'event',
                title: 'Summary 2',
                fields: {
                    summary: 'Salt-mark drifters were sighted moving north by skiff along the channel after midnight.',
                },
            },
            {
                type: 'character_sheet',
                title: 'Seraphina',
                fields: {
                    title: 'Seraphina',
                    identity: 'Wind-bitten Bryn coastal cartographer.',
                    traits: 'Observant.',
                },
            },
            {
                type: 'location_state',
                title: 'Bryn headland watchpost',
                fields: {
                    title: 'Bryn headland watchpost',
                    state: 'Active nighttime post.',
                },
            },
        ];

        const mock = await startMockLLM({
            scriptedReplies: Array.from({ length: 8 }, (_, i) => `*Seraphina nods.* "Note ${i + 1}."`),
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'rag-rewrite' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const cp = appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, api: 'custom' });
            const mockProfileName = cp.name;
            bootstrapVectorsBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            const importPath = await writeSeedGraphFile(resources, SEED_RECORDS, 'mg-rag-rewrite');

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, {
                enabled: true,
                autoExtractionEnabled: false,
                recallMethod: 'rag',
                ragUseQueryRewrite: true,
                ragRewriteApiPresetName: mockProfileName,
            }, { closeAfter: true });

            await sendMessageAndAwaitReply(page, 'The first watch starts.');
            await sendMessageAndAwaitReply(page, 'I survey the cliff side again.');
            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });
            await page.waitForTimeout(500);

            await rebuildMgVectors(page);

            mock.scriptToolCall({
                name: 'rewrite_recall_query',
                arguments: { rewritten_query: REWRITE_TARGET },
            });

            const beforeCount = mock.requests.length;

            await sendMessageAndAwaitReply(page, 'Anything from the last watch worth recalling?');

            const newRequests = mock.requests.slice(beforeCount);
            const rewriteRequest = newRequests.find(r =>
                r.url.includes('/chat/completions')
                && /rewrite_recall_query/.test(JSON.stringify(r.body || {})),
            );
            expect(rewriteRequest, 'a chat-completions call requesting the rewrite_recall_query tool should fire').toBeTruthy();

            const embedRequestsAfterRewrite = newRequests.filter(r => r.url.includes('/embeddings'));
            expect(embedRequestsAfterRewrite.length, 'at least one embed call for the recall query should fire').toBeGreaterThan(0);
            const rewriteEmbed = embedRequestsAfterRewrite.find(r =>
                r.body && Array.isArray(r.body.input) && r.body.input.some(s => String(s || '').includes('brass signal lantern')),
            );
            expect(rewriteEmbed, `expected an embed call carrying the rewritten query, saw bodies: ${
                JSON.stringify(embedRequestsAfterRewrite.map(r => r.body))}`).toBeTruthy();

            const trace = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const main = await import('/scripts/extensions/memory-graph/main.js');
                const store = await main.ensureMemoryStoreLoaded(ctx);
                return store?.lastRecallTrace || [];
            });
            const settingsDump = await page.evaluate(() => {
                const s = window.Luker.getContext().extensionSettings?.memory_graph || {};
                return {
                    recallMethod: s.recallMethod,
                    ragUseQueryRewrite: s.ragUseQueryRewrite,
                    ragRewriteApiPresetName: s.ragRewriteApiPresetName,
                    ragRewriteLlmPresetName: s.ragRewriteLlmPresetName,
                };
            });
            expect(settingsDump.recallMethod, 'recallMethod should be rag').toBe('rag');
            expect(settingsDump.ragUseQueryRewrite, 'ragUseQueryRewrite should be true').toBe(true);
            expect(settingsDump.ragRewriteApiPresetName, 'ragRewriteApiPresetName should match the mock profile').toBe(mockProfileName);

            const ragStep = trace.find(t => t.step === 'rag_recall');
            expect(ragStep, `expected a rag_recall trace step, got ${JSON.stringify(trace)}`).toBeTruthy();
            expect(
                ragStep.meta?.rewriteApplied,
                `expected rewriteApplied=true; full meta=${JSON.stringify(ragStep.meta)} requests=${JSON.stringify(newRequests.map(r => ({ u: r.url, hasRewriteTool: /rewrite_recall_query/.test(JSON.stringify(r.body || {})) })))}`,
            ).toBe(true);
            expect(ragStep.meta?.rewrittenQuery).toBe(REWRITE_TARGET);
            const seededIds = new Set(['n_1', 'n_2', 'n_3', 'n_4']);
            const seededHits = (ragStep.selected_ids || []).filter(id => seededIds.has(id));
            expect(
                seededHits.length,
                `expected at least one seeded node (n_1..n_4) in selected_ids, saw ${JSON.stringify(ragStep.selected_ids)}`,
            ).toBeGreaterThan(0);
        } finally {
            await mock?.stop();
        }
    });

    test('LLM recall route and finalize send forced tool_choice and inject selected node into reply prompt', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const TURNS = [
            'I climb to the watchpost with the new tide table tucked under my coat.',
            'The marker buoys look wrong from up here — further east than your chart says.',
            'Who could guide a skiff across that shelf in the dark?',
        ];
        const REPLIES = [
            '*Ash sets the lantern on the sill and checks the tide table twice.* "Slack water within the hour. We wait."',
            '*Ash traces the kelp shelf on the chart with one ink-dark finger.* "Then someone has to re-sound the channel before dawn."',
            '*Ash nods toward the black water below the rail.* "Maelis took a skiff through there last spring without scraping the hull once."',
        ];

        const mock = await startMockLLM({ scriptedReplies: [...REPLIES] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'llm-recall-route-finalize' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });
            const seedPath = await writeSeedGraphFile(resources, RECALL_SEED_RECORDS, 'mg-llm-recall-');

            mock.scriptCompletion((req) => {
                const names = req.toolNames || [];
                if (names.includes(ROUTE_TOOL)) {
                    return {
                        tool: ROUTE_TOOL,
                        arguments: {
                            action: 'drill',
                            selected_node_ids: [],
                            expand_plan: [],
                            reason: 'The pilot question needs the full candidate rows.',
                        },
                    };
                }
                if (names.includes(FINALIZE_TOOL)) {
                    return {
                        tool: FINALIZE_TOOL,
                        arguments: {
                            selected_node_ids: ['n_1'],
                            reason: 'Maelis is the pilot who knows the shelf.',
                        },
                    };
                }
                return null;
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

            await setMgSettings(page, {
                enabled: true,
                autoExtractionEnabled: false,
                recallEnabled: true,
                recallMethod: 'llm',
            }, { closeAfter: true });

            await sendMessageAndAwaitReply(page, TURNS[0]);
            await sendMessageAndAwaitReply(page, TURNS[1]);

            await importMgGraph(page, seedPath, { mode: 'bind-latest', closeAfter: true });
            await expect.poll(async () => {
                const state = await readMemoryGraphState(page);
                return state.nodes.map(node => node.id).sort().join(',');
            }, { timeout: 15_000 }).toBe('n_1,n_2,n_3,n_4');

            const before = mock.requests.length;
            await sendMessageAndAwaitReply(page, TURNS[2]);

            const routeRequests = recordsWithTool(mock, ROUTE_TOOL, before);
            const finalizeRequests = recordsWithTool(mock, FINALIZE_TOOL, before);
            expect(routeRequests, 'one route request, no retry').toHaveLength(1);
            expect(finalizeRequests, 'one finalize request, no retry').toHaveLength(1);

            expect(toolNamesOf(routeRequests[0].body)).toEqual([ROUTE_TOOL]);
            expect(routeRequests[0].body.tool_choice).toEqual({ type: 'function', function: { name: ROUTE_TOOL } });
            expect(toolNamesOf(finalizeRequests[0].body)).toEqual([FINALIZE_TOOL]);
            expect(finalizeRequests[0].body.tool_choice).toEqual({ type: 'function', function: { name: FINALIZE_TOOL } });

            const { lastRecallTrace } = await readMemoryGraphState(page);
            const steps = lastRecallTrace.map(step => step.step);
            const expectedOrder = ['plan_pass_1', 'expand_from_plan_1', 'drill_stagnated_1', 'finalize_pass'];
            expect(steps).toEqual(expect.arrayContaining(expectedOrder));
            const positions = expectedOrder.map(step => steps.indexOf(step));
            for (let i = 1; i < positions.length; i += 1) {
                expect(positions[i], `${expectedOrder[i]} must follow ${expectedOrder[i - 1]}`).toBeGreaterThan(positions[i - 1]);
            }
            const plan = lastRecallTrace.find(step => step.step === 'plan_pass_1');
            expect(plan.route.action).toBe('drill');
            expect(plan.stage1_candidates).toContain('n_1');
            const finalize = lastRecallTrace.find(step => step.step === 'finalize_pass');
            expect(finalize.selected_ids).toEqual(['n_1']);

            const mainGeneration = chatCompletionRecords(mock, before)
                .filter(record => record.receivedAt >= finalizeRequests[0].receivedAt)
                .filter(record => !toolNamesOf(record.body).some(name => name.startsWith('luker_rpg_')));
            expect(mainGeneration.length, 'the reply request follows recall').toBeGreaterThanOrEqual(1);
            expect(JSON.stringify(mainGeneration[mainGeneration.length - 1].body.messages)).toContain('Maelis Brine-Ward');
        } finally {
            await mock?.stop();
        }
    });

    test('clicking Stop on the recall toast aborts the in-flight route request without retry', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const TURNS = [
            'I bring the spare wick box up the ladder and set it beside the lantern.',
            'The fog bank has swallowed the third buoy entirely.',
            'Who was it that knew this channel blind?',
        ];
        const REPLIES = [
            '*Ash lifts the lid and sniffs the coils.* "Dry. Good. The salt has not reached them yet."',
            '*Ash lowers her spyglass slowly.* "Then we read the water by sound tonight."',
            '*Ash taps the chart where the shelf drops away.* "We will chart it ourselves at first light, then."',
        ];
        const ROUTE_HOLD_MS = 120_000;

        const mock = await startMockLLM({ scriptedReplies: [...REPLIES] });
        try {
            mock.setLatencyMs((_req, parsed) => (toolNamesOf(parsed).includes(ROUTE_TOOL) ? ROUTE_HOLD_MS : 0));
            const server = await startServer({ scope: resources, batchKey: 'memorygraph', scenarioId: 'recall-stop-closes-request' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });
            const seedPath = await writeSeedGraphFile(resources, RECALL_SEED_RECORDS, 'mg-recall-stop-');

            mock.scriptCompletion((req) => {
                const names = req.toolNames || [];
                if (names.includes(ROUTE_TOOL)) {
                    return { tool: ROUTE_TOOL, arguments: { action: 'finalize', selected_node_ids: ['n_1'], expand_plan: [], reason: 'Held route.' } };
                }
                if (names.includes(FINALIZE_TOOL)) {
                    return { tool: FINALIZE_TOOL, arguments: { selected_node_ids: ['n_1'], reason: 'Unreachable after Stop.' } };
                }
                return null;
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 30_000 });

            await setMgSettings(page, {
                enabled: true,
                autoExtractionEnabled: false,
                recallEnabled: true,
                recallMethod: 'llm',
            }, { closeAfter: true });

            await sendMessageAndAwaitReply(page, TURNS[0]);
            await sendMessageAndAwaitReply(page, TURNS[1]);

            await importMgGraph(page, seedPath, { mode: 'bind-latest', closeAfter: true });
            await expect.poll(async () => {
                const state = await readMemoryGraphState(page);
                return state.nodes.length;
            }, { timeout: 15_000 }).toBe(4);

            const before = mock.requests.length;
            const replyDone = sendMessageAndAwaitReply(page, TURNS[2], { timeoutMs: 180_000 });

            await expect.poll(() => recordsWithTool(mock, ROUTE_TOOL, before).length, { timeout: 60_000 }).toBe(1);
            const stopButton = page.locator('.toast .luker-toast-stop-button').first();
            await expect(stopButton).toBeVisible({ timeout: 10_000 });
            const stoppedAt = Date.now();
            await stopButton.click();

            await openMemoryWorkspace(page, { subview: 'settings' });
            await expect(memoryGraphStatus(page)).toHaveText(RECALL_CANCELLED_STATUS, { timeout: 10_000 });
            await closeWorkbench(page);
            await replyDone;

            const routeRecord = recordsWithTool(mock, ROUTE_TOOL, before)[0];
            await expect.poll(() => routeRecord.closedAt, { timeout: 10_000 }).not.toBeNull();
            expect(routeRecord.responseCompleted, 'closed by the client, not answered').toBe(false);
            expect(routeRecord.firstByteAt).toBeNull();
            expect(routeRecord.closedAt - stoppedAt).toBeGreaterThanOrEqual(0);
            expect(routeRecord.closedAt - stoppedAt).toBeLessThan(10_000);

            expect(recordsWithTool(mock, ROUTE_TOOL, before), 'no route retry after Stop').toHaveLength(1);
            expect(recordsWithTool(mock, FINALIZE_TOOL, before), 'no finalize after Stop').toHaveLength(0);
        } finally {
            await mock?.stop();
        }
    });
});
