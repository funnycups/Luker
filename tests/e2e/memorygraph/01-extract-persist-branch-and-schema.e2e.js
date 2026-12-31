// tests/e2e/memorygraph/01-extract-persist-branch-and-schema.e2e.js
//
// Consolidated Memory Graph core persistence, floor-anchor truncation,
// branch isolation, schema editing, import ID safety, and var_ops cooperation.

import { test, expect } from '../../harness/playwright.js';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    deleteMessageViaUI,
    branchFromMessageViaUI,
    reloadAndAwait,
} from '../_lib/page.js';
import { closeWorkbench } from '../_lib/ui-workbench.js';
import {
    importMgGraph,
    openMgGraphView,
    openMgSchemaEditor,
    openVarOpsPanel,
    getRenderedVarOpsRows,
    setMgSettings,
} from '../_lib/ui-mg-varops.js';

async function setupMgServer(scope, { scenarioId, scriptedReplies }) {
    const mock = await startMockLLM({ scriptedReplies });
    const server = await startServer({ scope, batchKey: 'memorygraph', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function writeGraphFile(scope, dirLabel, fileName, payload) {
    const tmpDir = (await scope.directory(dirLabel)).path;
    const filePath = resolve(tmpDir, fileName);
    writeFileSync(filePath, JSON.stringify(payload, null, 2));
    return filePath;
}

async function readTailAnchors(page) {
    return page.evaluate(async () => {
        const ctx = window.Luker.getContext();
        const mg = ctx.getExtensionApi?.('memory-graph');
        const session = await mg?.openSession?.(ctx);
        const titles = session
            ? session.listVisibleCandidates({}).map(n => n.title).filter(t => /TailAnchor/.test(t)).sort()
            : [];
        return { sessionOk: Boolean(session), chatLen: ctx.chat.length, titles };
    });
}

test.describe('Memory Graph — extract/import persist, floor anchor, branch isolation, schema, and var_ops', () => {
    test('import store, View Graph renders nodes, kill+restart keeps them', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'extract-render',
            scriptedReplies: [
                '*Seraphina folds the chart and meets your eyes.* "The lantern will hold another hour."',
                '*She traces a line on the chart with one knuckle.* "Three breakers north of the gull rocks."',
                '*Seraphina exhales slowly.* "The drifters know that channel better than we do."',
                '*She turns to the rail, spyglass raised.* "Hold. Don\'t speak for a moment."',
                '*Seraphina nods once.* "Then it is decided. We wait."',
            ],
        });

        try {
            const importPath = await writeGraphFile(resources, 'mg-import', 'seed-store.json', {
                version: 2,
                nodeSeq: 3,
                seqCounter: 3,
                appliedSeqTo: 3,
                loggedSeqTo: 3,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'event', level: 'semantic',
                        title: 'Summary 1', parentId: '', childrenIds: [],
                        fields: { summary: '时间：第一夜；user 与 Seraphina 在 Bryn 断崖点亮信号灯并完成初次巡视。' },
                        seqTo: 1,
                    },
                    n_2: {
                        id: 'n_2', type: 'character_sheet', level: 'semantic',
                        title: 'Seraphina', parentId: '', childrenIds: [],
                        fields: {
                            title: 'Seraphina',
                            aliases: '海图官 Sera',
                            identity: 'Bryn 断崖的常驻海图官，前盐礁灯塔守备。',
                            traits: '冷静、寡言、对夜风极敏感。',
                        },
                        seqTo: 2,
                    },
                    n_3: {
                        id: 'n_3', type: 'location_state', level: 'semantic',
                        title: 'Bryn headland watchpost', parentId: '', childrenIds: [],
                        fields: {
                            title: 'Bryn headland watchpost',
                            controller: 'Seraphina',
                            state: '夜间执勤；信号灯已修剪。',
                            resources: '黄铜望远镜，备用油壶，潮汐图。',
                        },
                        seqTo: 3,
                    },
                },
                edges: [],
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true, autoExtractionEnabled: true }, { closeAfter: true });

            for (const t of [
                'I walked the cliff path. The wind is cold but the lantern holds.',
                'The drifters were silent tonight. I think they passed north.',
                'The reef glows pale where the moon catches the swell.',
                'I will keep watch until the third bell. Rest if you can.',
                'The lantern is trimmed. We are ready.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });

            await openMgGraphView(page);
            await page.waitForFunction(() => {
                const canvas = document.querySelector('.wbench .mlens .ml-graph-canvas canvas');
                const counts = Array.from(document.querySelectorAll('.wbench .mlens .ml-legend-count'))
                    .reduce((sum, el) => sum + Number(el.textContent || 0), 0);
                return Boolean(canvas) && counts >= 3;
            }, null, { timeout: 15_000 });
            await closeWorkbench(page);

            const preRestartNodes = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                return session ? session.listVisibleCandidates({}).map(n => ({ id: n.id, title: n.title })) : [];
            });
            expect(preRestartNodes.length, 'imported nodes should be visible').toBeGreaterThanOrEqual(3);
            expect(preRestartNodes.map(n => n.title)).toEqual(expect.arrayContaining(['Seraphina', 'Bryn headland watchpost']));

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true }, { closeAfter: true });

            await openMgGraphView(page);
            await page.waitForFunction(() => {
                const canvas = document.querySelector('.wbench .mlens .ml-graph-canvas canvas');
                const counts = Array.from(document.querySelectorAll('.wbench .mlens .ml-legend-count'))
                    .reduce((sum, el) => sum + Number(el.textContent || 0), 0);
                return Boolean(canvas) && counts >= 3;
            }, null, { timeout: 15_000 });
            await closeWorkbench(page);

            const postRestartNodes = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                return session ? session.listVisibleCandidates({}).map(n => ({ id: n.id, title: n.title })) : [];
            });
            expect(
                postRestartNodes.length,
                'MG nodes must survive server restart (floor_log + meta sidecars are the durable record)',
            ).toBeGreaterThanOrEqual(3);
            expect(postRestartNodes.map(n => n.title)).toEqual(expect.arrayContaining(['Seraphina', 'Bryn headland watchpost']));
        } finally {
            await mock?.stop();
        }
    });

    test('session-write floor anchor: delete last assistant truncates bound sentinels', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'floor-anchor',
            scriptedReplies: [
                '*Seraphina folds the chart and meets your eyes.* "The lantern will hold."',
                '*She traces a line on the chart with one knuckle.* "Breakers north of the gulls."',
                '*Seraphina exhales slowly.* "The drifters know that channel better than we do."',
                '*She turns to the rail, spyglass raised.* "Hold. Don\'t speak for a moment."',
                '*Seraphina nods once.* "Then it is decided. We wait."',
            ],
        });

        try {
            const importPath = await writeGraphFile(resources, 'mg-anchor', 'sentinels.json', {
                version: 2,
                nodeSeq: 3,
                seqCounter: 5,
                appliedSeqTo: 5,
                loggedSeqTo: 5,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'character_sheet', level: 'semantic',
                        title: 'TailAnchorChar-A', parentId: '', childrenIds: [],
                        fields: {
                            title: 'TailAnchorChar-A',
                            identity: '时间：第五幕末段；user 临时召唤的盐礁夜哨。',
                            traits: '冷静、寡言、对夜风极敏感。',
                        },
                        seqTo: 5,
                    },
                    n_2: {
                        id: 'n_2', type: 'character_sheet', level: 'semantic',
                        title: 'TailAnchorChar-B', parentId: '', childrenIds: [],
                        fields: {
                            title: 'TailAnchorChar-B',
                            identity: '时间：第五幕末段；与 TailAnchorChar-A 同行的轻舟匠。',
                            traits: '务实、爱讲冷笑话。',
                        },
                        seqTo: 5,
                    },
                    n_3: {
                        id: 'n_3', type: 'location_state', level: 'semantic',
                        title: 'TailAnchorPost', parentId: '', childrenIds: [],
                        fields: {
                            title: 'TailAnchorPost',
                            state: '夜风骤起；信号灯被风吹斜。',
                            controller: 'Seraphina',
                        },
                        seqTo: 5,
                    },
                },
                edges: [],
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true, autoExtractionEnabled: true }, { closeAfter: true });

            for (const t of [
                'The first watch begins. The lantern is steady.',
                'A skiff drifted south of the gull rocks an hour ago.',
                'The reef sounds different tonight — slower, like breath.',
                'I think the drifters are coming back along the old salt-mark.',
                'Hold the watch. I will fetch the chart.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            await setMgSettings(page, { autoExtractionEnabled: false });
            await importMgGraph(page, importPath, { mode: 'bind-latest', closeAfter: true });

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            const beforeDelete = await readTailAnchors(page);
            expect(beforeDelete.sessionOk, 'memory-graph session must open after reload').toBe(true);
            expect(beforeDelete.titles).toEqual([
                'TailAnchorChar-A',
                'TailAnchorChar-B',
                'TailAnchorPost',
            ]);

            const lastAssistantId = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                for (let i = ctx.chat.length - 1; i >= 0; i--) {
                    if (!ctx.chat[i]?.is_user) return i;
                }
                return -1;
            });
            expect(lastAssistantId, 'expected an assistant message at the tail').toBeGreaterThanOrEqual(0);

            const mes = page.locator(`.mes[mesid="${lastAssistantId}"]`);
            await mes.scrollIntoViewIfNeeded({ timeout: 5000 });
            await mes.hover();

            const mgTruncateSaved = page.waitForResponse(
                r => r.url().includes('/api/chats/state/') && r.request().method() === 'POST',
                { timeout: 15_000 },
            );
            await deleteMessageViaUI(page, lastAssistantId);

            await page.waitForFunction((prevLen) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.length === prevLen - 1;
            }, beforeDelete.chatLen, { timeout: 15_000 });
            await mgTruncateSaved;
            await expect.poll(async () => (await readTailAnchors(page)).titles, { timeout: 15_000 }).toEqual([]);

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            const afterDelete = await readTailAnchors(page);
            expect(afterDelete.sessionOk, 'memory-graph session must open after reload').toBe(true);
            expect(afterDelete.chatLen, 'the reloaded chat must have one message fewer').toBe(beforeDelete.chatLen - 1);
            expect(
                afterDelete.titles,
                `expected all TailAnchor sentinels to truncate with the deleted floor, but these survived: ${JSON.stringify(afterDelete.titles)}`,
            ).toEqual([]);
        } finally {
            await mock?.stop();
        }
    });

    test('branch via UI isolates source late sentinels and keeps branch sentinel', async ({ page, resources }) => {
        test.setTimeout(240_000);
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'branch-isolation',
            scriptedReplies: [
                '*Seraphina folds the chart and meets your eyes.* "The lantern will hold another hour."',
                '*She traces a line on the chart with one knuckle.* "Three breakers north of the gull rocks."',
                '*Seraphina exhales slowly.* "The drifters know that channel better than we do."',
                '*She turns to the rail, spyglass raised.* "Hold. Don\'t speak for a moment."',
                '*Seraphina nods once.* "Then it is decided. We wait."',
                '*Ash takes a breath, considering the alternate path.* "Chart toward the headland instead — the reef gives a different account from that angle."',
            ],
        });

        try {
            const tmpDir = (await resources.directory('mg-branch')).path;
            const sourceImportPath = resolve(tmpDir, 'source-sentinels.json');
            const branchImportPath = resolve(tmpDir, 'branch-sentinel.json');

            writeFileSync(sourceImportPath, JSON.stringify({
                version: 2,
                nodeSeq: 3,
                seqCounter: 5,
                appliedSeqTo: 5,
                loggedSeqTo: 5,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'character_sheet', level: 'semantic',
                        title: 'SOURCE-S1 cliff lantern keeper', parentId: '', childrenIds: [],
                        fields: {
                            title: 'SOURCE-S1 cliff lantern keeper',
                            identity: 'Bryn 断崖夜哨；第一夜负责修剪信号灯。',
                            traits: '冷静、寡言、对夜风极敏感。',
                        },
                        seqTo: 5,
                    },
                    n_2: {
                        id: 'n_2', type: 'character_sheet', level: 'semantic',
                        title: 'SOURCE-S2 reef sentinel', parentId: '', childrenIds: [],
                        fields: {
                            title: 'SOURCE-S2 reef sentinel',
                            identity: '夜间礁石回响监视员；第一夜中段记录涌动征兆。',
                            traits: '感官敏锐，对礁石声响极为熟悉。',
                        },
                        seqTo: 5,
                    },
                    n_3: {
                        id: 'n_3', type: 'character_sheet', level: 'semantic',
                        title: 'SOURCE-S3 Seraphina latest', parentId: '', childrenIds: [],
                        fields: {
                            title: 'SOURCE-S3 Seraphina latest',
                            identity: 'Bryn 断崖的常驻海图官；本夜后段决定按兵不动等待天明。',
                            traits: '冷静、寡言、对夜风极敏感；今夜情绪偏沉重。',
                        },
                        seqTo: 5,
                    },
                },
                edges: [],
            }, null, 2));

            writeFileSync(branchImportPath, JSON.stringify({
                version: 2,
                nodeSeq: 1,
                seqCounter: 3,
                appliedSeqTo: 3,
                loggedSeqTo: 3,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'character_sheet', level: 'semantic',
                        title: 'BRANCH-ONLY chart-side scout', parentId: '', childrenIds: [],
                        fields: {
                            title: 'BRANCH-ONLY chart-side scout',
                            identity: '只在分支线出现的侦察员；负责勘察断崖侧的礁石阵列。',
                            traits: '只存在于分支聊天；绝不能泄漏回原线。',
                        },
                        seqTo: 3,
                    },
                },
                edges: [],
            }, null, 2));

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true }, { closeAfter: true });

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 });

            for (const t of [
                'The first watch begins. The lantern is steady.',
                'A skiff drifted south of the gull rocks an hour ago.',
                'The reef sounds different tonight — slower, like breath.',
                'I think the drifters are coming back along the old salt-mark.',
                'Hold the watch. I will fetch the chart.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            await importMgGraph(page, sourceImportPath, { mode: 'bind-latest', closeAfter: true });

            const sourceSnapshot = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                const titles = session
                    ? session.listVisibleCandidates({}).map(n => n.title).filter(t => /SOURCE-S/.test(t)).sort()
                    : [];
                return { sourceChatId: ctx.getCurrentChatId?.() || '', sourceTitles: titles };
            });
            expect(sourceSnapshot.sourceTitles).toEqual([
                'SOURCE-S1 cliff lantern keeper',
                'SOURCE-S2 reef sentinel',
                'SOURCE-S3 Seraphina latest',
            ]);

            await branchFromMessageViaUI(page, 2);
            await page.waitForFunction((srcId) => {
                const cur = window.Luker.getContext().getCurrentChatId?.() || '';
                return Boolean(cur) && cur !== srcId;
            }, sourceSnapshot.sourceChatId, { timeout: 15_000 });

            const branchChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId?.() || '');
            expect(branchChatId, `branch chat id should differ from source (${sourceSnapshot.sourceChatId})`).not.toBe(sourceSnapshot.sourceChatId);

            await sendMessageAndAwaitReply(page, 'Chart toward the headland instead — let me see the south reef.');
            await importMgGraph(page, branchImportPath, { mode: 'bind-latest', closeAfter: true });

            const branchSnapshot = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                const cands = session ? session.listVisibleCandidates({}) : [];
                return {
                    branchChatId: ctx.getCurrentChatId?.() || '',
                    branchTitles: cands.map(n => n.title).filter(t => /BRANCH-ONLY/.test(t)),
                    leakedSourceTitles: cands.map(n => n.title).filter(t => /SOURCE-S/.test(t)).sort(),
                };
            });
            expect(branchSnapshot.branchTitles, 'branch can see its own sentinel').toContain('BRANCH-ONLY chart-side scout');
            expect(
                branchSnapshot.leakedSourceTitles,
                `branch must NOT see SOURCE-S* sentinels; leaked=${JSON.stringify(branchSnapshot.leakedSourceTitles)}`,
            ).toEqual([]);
        } finally {
            await mock?.stop();
        }
    });

    test('schema editor: add record item to event, save, restart, item persists', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const CUSTOM_FIELD = 'omen_score';
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'schema-add-field',
            scriptedReplies: [
                '*Seraphina looks up from the chart.* "The lantern wants more oil before the next watch."',
                '*She marks a faint line on the chart.* "Note that — the wind shifted east an hour ago."',
                '*A measured nod.* "Hold here. The watch will turn at the third bell."',
            ],
        });

        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true, autoExtractionEnabled: false, recallEnabled: false }, { closeAfter: true });

            for (const t of [
                'The first watch is calm. The lantern is steady.',
                'A skiff drifted south of the gull rocks an hour ago.',
                'Hold the watch. I will fetch the chart.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            const schema = await openMgSchemaEditor(page);
            await schema.locator('.ml-schema-list .ml-schema-type', {
                has: page.locator('.ml-schema-type-name', { hasText: /^(Event|事件)$/ }),
            }).first().click();

            await schema.locator('.ml-schema-additem').first().click();
            const newInput = schema.locator('.ml-schema-item.is-new .ml-schema-itemname').last();
            await newInput.waitFor({ state: 'visible', timeout: 5000 });
            await newInput.fill(CUSTOM_FIELD);

            await schema.locator('.ml-schema-bar .lw-btn.is-primary').first().click();
            const confirmModal = page.locator('.wbench .mlens .ml-dialog-backdrop:has(.ml-schema-modal)').last();
            await confirmModal.waitFor({ state: 'visible', timeout: 5000 });
            await confirmModal.locator('.ml-schema-modal-foot .lw-btn.is-primary').first().click();
            await confirmModal.waitFor({ state: 'detached', timeout: 10_000 });

            await closeWorkbench(page);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true });

            const reopened = await openMgSchemaEditor(page);
            await reopened.locator('.ml-schema-list .ml-schema-type', {
                has: page.locator('.ml-schema-type-name', { hasText: /^(Event|事件)$/ }),
            }).first().click();
            const itemLabels = await reopened.locator('.ml-schema-editor .ml-schema-itemname')
                .evaluateAll((inputs) => inputs.map((el) => String(el.value || '')));
            expect(
                itemLabels,
                `event record items should contain "${CUSTOM_FIELD}" after restart; saw: ${JSON.stringify(itemLabels)}`,
            ).toContain(CUSTOM_FIELD);

            await closeWorkbench(page);
        } finally {
            await mock?.stop();
        }
    });

    test('import wipes originals and rederives nodeSeq without ID collisions', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'import-no-collision',
            scriptedReplies: [
                '*Seraphina folds the chart and meets your eyes.* "The lantern will hold another hour."',
                '*She traces a line on the chart with one knuckle.* "Three breakers north of the gull rocks."',
                '*Seraphina exhales slowly.* "The drifters know that channel."',
                '*She turns to the rail, spyglass raised.* "Hold a moment."',
                '*Seraphina nods.* "Then it is decided. We wait."',
            ],
        });

        try {
            const tmpDir = (await resources.directory('mg-collision')).path;
            const origPath = resolve(tmpDir, 'orig.json');
            const importedPath = resolve(tmpDir, 'imported.json');

            const origNodes = {};
            for (let i = 1; i <= 5; i++) {
                origNodes[`n_${i}`] = {
                    id: `n_${i}`, type: 'character_sheet', level: 'semantic',
                    title: `ORIG-${i}`, parentId: '', childrenIds: [],
                    fields: {
                        title: `ORIG-${i}`,
                        identity: `时间：原始第 ${i} 幕；user 在 Bryn 断崖记录第 ${i} 个夜哨人物。`,
                    },
                    seqTo: i,
                };
            }
            writeFileSync(origPath, JSON.stringify({
                version: 2,
                nodeSeq: 5,
                seqCounter: 5,
                appliedSeqTo: 5,
                loggedSeqTo: 5,
                nodes: origNodes,
                edges: [],
            }, null, 2));

            writeFileSync(importedPath, JSON.stringify({
                version: 2,
                nodeSeq: 3,
                seqCounter: 3,
                appliedSeqTo: 3,
                loggedSeqTo: 3,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'character_sheet', level: 'semantic',
                        title: 'IMPORTED-1 collision candidate', parentId: '', childrenIds: [],
                        fields: {
                            title: 'IMPORTED-1 collision candidate',
                            identity: '时间：导入第 1 幕；来自另一个聊天导出文件的人物 1。',
                        },
                        seqTo: 1,
                    },
                    n_2: {
                        id: 'n_2', type: 'character_sheet', level: 'semantic',
                        title: 'IMPORTED-2 collision candidate', parentId: '', childrenIds: [],
                        fields: {
                            title: 'IMPORTED-2 collision candidate',
                            identity: '时间：导入第 2 幕；来自另一个聊天导出文件的人物 2。',
                        },
                        seqTo: 2,
                    },
                    n_3: {
                        id: 'n_3', type: 'character_sheet', level: 'semantic',
                        title: 'IMPORTED-3 collision candidate', parentId: '', childrenIds: [],
                        fields: {
                            title: 'IMPORTED-3 collision candidate',
                            identity: '时间：导入第 3 幕；来自另一个聊天导出文件的人物 3。',
                        },
                        seqTo: 3,
                    },
                },
                edges: [],
            }, null, 2));

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true }, { closeAfter: true });

            for (const t of [
                'The first watch begins. The lantern is steady.',
                'A skiff drifted south of the gull rocks.',
                'The reef sounds different tonight.',
                'I think the drifters are coming back.',
                'Hold the watch. I will fetch the chart.',
            ]) {
                await sendMessageAndAwaitReply(page, t);
            }

            await importMgGraph(page, origPath, { mode: 'bind-latest', closeAfter: true });
            await expect.poll(async () => page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                return session ? session.listVisibleCandidates({}).map(n => n.title).filter(t => /ORIG-/.test(t)).sort() : [];
            }), { timeout: 10_000 }).toEqual(['ORIG-1', 'ORIG-2', 'ORIG-3', 'ORIG-4', 'ORIG-5']);

            await importMgGraph(page, importedPath, { mode: 'bind-latest', closeAfter: true });
            await expect.poll(async () => page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                return session ? session.listVisibleCandidates({}).some(n => /IMPORTED-/.test(n.title)) : false;
            }), { timeout: 10_000 }).toBe(true);
            const afterImport = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                if (!session) return { importedTitles: [], originalsGone: false, maxNodeId: 0 };
                const cands = session.listVisibleCandidates({});
                const importedTitles = cands.map(n => n.title).filter(t => /IMPORTED-/.test(t)).sort();
                const originalsGone = !cands.some(n => /ORIG-/.test(n.title));
                const maxNodeId = cands
                    .map(n => /^n_(\d+)$/.exec(n.id))
                    .filter(Boolean)
                    .map(m => Number(m[1]))
                    .reduce((max, v) => Math.max(max, v), 0);
                return { importedTitles, originalsGone, maxNodeId };
            });
            expect(afterImport.importedTitles).toEqual([
                'IMPORTED-1 collision candidate',
                'IMPORTED-2 collision candidate',
                'IMPORTED-3 collision candidate',
            ]);
            expect(afterImport.originalsGone, 'replace-mode import wipes the originals').toBe(true);
            expect(afterImport.maxNodeId, 'max imported id is 3').toBe(3);

            const runtimeNodeSeq = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mod = await import('/scripts/extensions/memory-graph/main.js');
                const store = await mod.ensureMemoryStoreLoaded(ctx);
                return Number(store?.nodeSeq || 0);
            });
            expect(
                runtimeNodeSeq,
                'runtime nodeSeq must be >= 3 after importing nodes at n_1..n_3 (would otherwise collide)',
            ).toBeGreaterThanOrEqual(3);
        } finally {
            await mock?.stop();
        }
    });

    test('MG + var_ops cooperation: setvar lands in flask panel and MG field expands {{getvar::*}}', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const SETVAR_REPLY = '*Seraphina lifts the chart with both hands.* {{setvar::current_omen_threshold::7.5}} "The threshold for tonight reads 7.5 — anything past that and we lift the watch."';
        const { server, mock } = await setupMgServer(resources, {
            scenarioId: 'mg-var-ops',
            scriptedReplies: [SETVAR_REPLY],
        });

        try {
            const importPath = await writeGraphFile(resources, 'mg-varops', 'macro-node.json', {
                version: 2,
                nodeSeq: 1,
                seqCounter: 1,
                appliedSeqTo: 1,
                loggedSeqTo: 1,
                nodes: {
                    n_1: {
                        id: 'n_1', type: 'character_sheet', level: 'semantic',
                        title: 'Reef-shudder watch threshold tracker', parentId: '', childrenIds: [],
                        fields: {
                            title: 'Reef-shudder watch threshold tracker',
                            identity: '负责礁石回响阈值监测的夜哨；阈值为 {{getvar::current_omen_threshold}}。',
                        },
                        seqTo: 1,
                    },
                },
                edges: [],
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await setMgSettings(page, { enabled: true }, { closeAfter: true });

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 });

            const { replyId } = await sendMessageAndAwaitReply(page, 'Read me the threshold for tonight.');
            await page.waitForFunction((id) => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat?.[id];
                return Boolean(m && Array.isArray(m?.extra?.var_ops) && m.extra.var_ops.length > 0);
            }, replyId, { timeout: 15_000 });

            await openVarOpsPanel(page, replyId);
            const rows = await getRenderedVarOpsRows(page);
            expect(rows).toEqual([
                { op: 'setvar', key: 'current_omen_threshold', value: '7.5', path: '' },
            ]);
            await page.locator('.popup:visible .popup-button-cancel').last().click();
            await page.locator('.var-ops-panel').waitFor({ state: 'detached', timeout: 5000 });

            const varSeen = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chatMetadata?.variables?.current_omen_threshold ?? null;
            });
            expect(varSeen).toBe('7.5');

            await importMgGraph(page, importPath, { mode: 'bind-latest' });

            await openMgGraphView(page);
            await page.waitForFunction(() => {
                const canvas = document.querySelector('.wbench .mlens .ml-graph-canvas canvas');
                const counts = Array.from(document.querySelectorAll('.wbench .mlens .ml-legend-count'))
                    .reduce((sum, el) => sum + Number(el.textContent || 0), 0);
                return Boolean(canvas) && counts >= 1;
            }, null, { timeout: 15_000 });
            await closeWorkbench(page);

            const expansion = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const mg = ctx.getExtensionApi?.('memory-graph');
                const session = await mg?.openSession?.(ctx);
                const cands = session ? session.listVisibleCandidates({}) : [];
                const node = cands.find(n => n.title === 'Reef-shudder watch threshold tracker');
                const raw = String(node?.fields?.identity || '');
                const expanded = typeof ctx.substituteParams === 'function'
                    ? ctx.substituteParams(raw)
                    : raw;
                return { raw, expanded };
            });
            expect(expansion.raw, 'MG stores macro tokens verbatim').toContain('{{getvar::current_omen_threshold}}');
            expect(expansion.expanded, 'substituteParams should expand the token to 7.5').toContain('7.5');
            expect(expansion.expanded, 'post-expansion should not still contain the raw macro').not.toContain('{{getvar::');
        } finally {
            await mock?.stop();
        }
    });
});
