import { resolve } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { markOnboarded, bootstrapCustomBackend, appendConnectionProfile } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    createNewChatViaUI,
} from '../_lib/page.js';
import { migrateViaAdminUI, closeAdminPanel, fetchStorageStatus } from '../_lib/storage-ui.js';
import {
    openMergeDialogViaUI,
    addSourceToMerge,
    dragSegmentToIndex,
    setSegmentRangeInDialog,
    submitMergeDialog,
    takeStepScreenshot,
} from '../_lib/ui-chat-merge-split.js';

async function bootMergeSplitScenario(scope, { batchKey = 'chat', scenarioId, scriptedReplies }) {
    const mock = await startMockLLM({ scriptedReplies });
    const server = await startServer({ scope, batchKey, scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function openSeraphinaChat(page, baseURL) {
    await awaitMainUI(page, baseURL);
    await selectCharacterByName(page, 'Seraphina');
    await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
}

test.describe('chat merge and split workflows', () => {
    test('merge two chats preserves order and source chats', async ({ resources, page }) => {
        const { server, mock } = await bootMergeSplitScenario(resources, {
            scenarioId: 'merge-basic',
            scriptedReplies: [
                '*Seraphina folds the chart in half.* "Reply A1: I hear the wind shifting south."',
                '*Seraphina trims the lantern wick.* "Reply A2: it will be a long watch tonight."',
                '*Seraphina sets a brass weight on the chart corner.* "Reply B1: the reef is restless again."',
                '*Seraphina taps the spyglass barrel.* "Reply B2: we should mark the second breaker."',
            ],
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const chatAId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(chatAId).toBeTruthy();
            await sendMessageAndAwaitReply(page, 'Turn A1: do you hear that wind?');
            await sendMessageAndAwaitReply(page, 'Turn A2: how long this watch?');

            await createNewChatViaUI(page);
            const chatBId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(chatBId).toBeTruthy();
            expect(chatBId).not.toBe(chatAId);
            await sendMessageAndAwaitReply(page, 'Turn B1: any sign of the reef?');
            await sendMessageAndAwaitReply(page, 'Turn B2: mark the second breaker?');
            await takeStepScreenshot(page, '01-two-chats-ready');

            const dialog = await openMergeDialogViaUI(page);
            await addSourceToMerge(page, dialog, chatAId);
            await addSourceToMerge(page, dialog, chatBId);
            await takeStepScreenshot(page, '02-merge-dialog-two-sources');

            const mergedName = 'merged-basic';
            await submitMergeDialog(page, dialog, mergedName);
            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                mergedName,
                { timeout: 15_000 },
            );
            await takeStepScreenshot(page, '03-merged-chat-opened');

            const messageBubbles = page.locator('#chat .mes');
            await expect(messageBubbles).toHaveCount(10);
            const messages = await page.locator('#chat .mes .mes_text').allInnerTexts();
            expect(messages[1]).toContain('Turn A1');
            expect(messages[2]).toContain('Reply A1');
            expect(messages[3]).toContain('Turn A2');
            expect(messages[4]).toContain('Reply A2');
            expect(messages[6]).toContain('Turn B1');
            expect(messages[7]).toContain('Reply B1');
            expect(messages[8]).toContain('Turn B2');
            expect(messages[9]).toContain('Reply B2');

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const files = readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
            expect(files, `expected source A still present; got ${JSON.stringify(files)}`)
                .toContain(`${chatAId}.jsonl`);
            expect(files, `expected source B still present; got ${JSON.stringify(files)}`)
                .toContain(`${chatBId}.jsonl`);
            expect(files, `expected merged file written; got ${JSON.stringify(files)}`)
                .toContain(`${mergedName}.jsonl`);

            const mergedPath = resolve(chatsDir, `${mergedName}.jsonl`);
            const lines = readFileSync(mergedPath, 'utf-8').trim().split('\n');
            expect(lines, `expected 1 header + 10 messages; got ${lines.length} lines`).toHaveLength(11);
            const bodyMessages = lines.slice(1).map(l => JSON.parse(l).mes);
            expect(bodyMessages[1]).toContain('Turn A1');
            expect(bodyMessages[2]).toContain('Reply A1');
            expect(bodyMessages[3]).toContain('Turn A2');
            expect(bodyMessages[4]).toContain('Reply A2');
            expect(bodyMessages[6]).toContain('Turn B1');
            expect(bodyMessages[7]).toContain('Reply B1');
            expect(bodyMessages[8]).toContain('Turn B2');
            expect(bodyMessages[9]).toContain('Reply B2');
        } finally {
            await mock.stop();
        }
    });

    test('drag handle moves source C to the front so merged file leads with C', async ({ resources, page }) => {
        const { server, mock } = await bootMergeSplitScenario(resources, {
            scenarioId: 'merge-three-reorder',
            scriptedReplies: [
                '*Seraphina nods once.* "rA: the rope is fast."',
                '*Seraphina turns the lantern.* "rB: the cable is humming."',
                '*Seraphina lowers the spyglass.* "rC: the cliff face is loose."',
            ],
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const ids = [];
            for (const label of ['A', 'B', 'C']) {
                if (label !== 'A') await createNewChatViaUI(page);
                const id = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
                expect(id).toBeTruthy();
                ids.push(id);
                await sendMessageAndAwaitReply(page, `msg ${label}`);
            }
            expect(new Set(ids).size, `ids should be distinct; got ${JSON.stringify(ids)}`).toBe(3);

            const dialog = await openMergeDialogViaUI(page);
            for (const id of ids) await addSourceToMerge(page, dialog, id);
            await takeStepScreenshot(page, '04-merge-dialog-three-sources');

            const beforeOrder = await dialog.locator('.cms-segment-row').evaluateAll(
                rows => rows.map(r => r.dataset.source),
            );
            expect(beforeOrder).toEqual(ids);

            await dragSegmentToIndex(dialog, 2, 0);
            await takeStepScreenshot(page, '05-merge-dialog-after-drag');

            const afterOrder = await dialog.locator('.cms-segment-row').evaluateAll(
                rows => rows.map(r => r.dataset.source),
            );
            expect(afterOrder, `drag should put C first; got ${JSON.stringify(afterOrder)}`)
                .toEqual([ids[2], ids[0], ids[1]]);

            const mergedName = 'merged-reordered';
            await submitMergeDialog(page, dialog, mergedName);
            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                mergedName,
                { timeout: 15_000 },
            );

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const mergedPath = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder, `${mergedName}.jsonl`);
            const lines = readFileSync(mergedPath, 'utf-8').trim().split('\n');
            expect(lines, `expected 1 header + 9 messages; got ${lines.length}`).toHaveLength(10);
            const bodyMessages = lines.slice(1).map(l => JSON.parse(l).mes);
            expect(bodyMessages[1]).toContain('msg C');
            expect(bodyMessages[2]).toContain('rC');
            expect(bodyMessages[4]).toContain('msg A');
            expect(bodyMessages[5]).toContain('rA');
            expect(bodyMessages[7]).toContain('msg B');
            expect(bodyMessages[8]).toContain('rB');
        } finally {
            await mock.stop();
        }
    });

    test('range inputs feed per-segment body slices into the merged file', async ({ resources, page }) => {
        const replies = Array.from({ length: 12 }, (_, i) => `r${i}`);
        const { server, mock } = await bootMergeSplitScenario(resources, {
            scenarioId: 'merge-trim-ranges',
            scriptedReplies: replies,
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const ids = [];
            const labels = ['A', 'B', 'C'];
            const counts = [4, 3, 5];
            for (let i = 0; i < labels.length; i++) {
                if (i > 0) await createNewChatViaUI(page);
                const id = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
                expect(id).toBeTruthy();
                ids.push(id);
                for (let j = 0; j < counts[i]; j++) {
                    await sendMessageAndAwaitReply(page, `${labels[i]} msg ${j}`);
                }
            }
            expect(new Set(ids).size, `ids must be distinct; got ${JSON.stringify(ids)}`).toBe(3);

            const dialog = await openMergeDialogViaUI(page);
            for (const id of ids) await addSourceToMerge(page, dialog, id);

            const totals = await dialog.locator('.cms-segment-count').evaluateAll(
                cells => cells.map(c => Number(c.textContent.split('/')[1])),
            );
            expect(totals, `dialog totals should be [9, 7, 11]; got ${JSON.stringify(totals)}`)
                .toEqual([9, 7, 11]);

            await setSegmentRangeInDialog(dialog, 1, 0, 2);
            await setSegmentRangeInDialog(dialog, 2, 7, 11);
            await takeStepScreenshot(page, '06-merge-dialog-trimmed');

            const trimmed = await dialog.locator('.cms-segment-row').evaluateAll(
                rows => rows.map(r => [Number(r.dataset.from), Number(r.dataset.to)]),
            );
            expect(trimmed).toEqual([[0, 9], [0, 2], [7, 11]]);

            const mergedName = 'merged-trimmed';
            await submitMergeDialog(page, dialog, mergedName);
            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                mergedName,
                { timeout: 15_000 },
            );

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const mergedPath = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder, `${mergedName}.jsonl`);
            const lines = readFileSync(mergedPath, 'utf-8').trim().split('\n');
            expect(lines, `expected 1 header + 15 messages; got ${lines.length}`).toHaveLength(16);
            const bodyMesgs = lines.slice(1).map(l => JSON.parse(l).mes);

            expect(bodyMesgs).toHaveLength(15);
            expect(bodyMesgs[1]).toBe('A msg 0');
            expect(bodyMesgs[2]).toBe('r0');
            expect(bodyMesgs[3]).toBe('A msg 1');
            expect(bodyMesgs[7]).toBe('A msg 3');
            expect(bodyMesgs[8]).toBe('r3');
            expect(bodyMesgs[10]).toBe('B msg 0');
            expect(bodyMesgs[11]).toBe('C msg 3');
            expect(bodyMesgs[12]).toBe('r10');
            expect(bodyMesgs[13]).toBe('C msg 4');
            expect(bodyMesgs[14]).toBe('r11');
        } finally {
            await mock.stop();
        }
    });

    test('merge succeeds end-to-end after migrating storage to sqlite', async ({ resources, page }) => {
        const { server, mock } = await bootMergeSplitScenario(resources, {
            batchKey: 'storage',
            scenarioId: 'merge-db-mode',
            scriptedReplies: [
                '*Seraphina folds the chart in half.* "Reply A1: I hear the wind shifting south."',
                '*Seraphina trims the lantern wick.* "Reply A2: it will be a long watch tonight."',
                '*Seraphina sets a brass weight on the chart corner.* "Reply B1: the reef is restless again."',
                '*Seraphina taps the spyglass barrel.* "Reply B2: we should mark the second breaker."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);

            const preStatus = await fetchStorageStatus(page);
            expect(preStatus.currentMode, 'server should start in fs mode').toBe('fs');

            await migrateViaAdminUI(page, 'sqlite');
            const postStatus = await fetchStorageStatus(page);
            expect(postStatus.currentMode, 'after migration the backend should be sqlite').toBe('sqlite');
            await closeAdminPanel(page);

            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const chatAId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(chatAId, 'chat A must have a real chat id').toBeTruthy();
            await sendMessageAndAwaitReply(page, 'Turn A1: do you hear that wind?');
            await sendMessageAndAwaitReply(page, 'Turn A2: how long this watch?');

            await createNewChatViaUI(page);
            const chatBId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(chatBId, 'chat B must have a fresh chat id').toBeTruthy();
            expect(chatBId).not.toBe(chatAId);
            await sendMessageAndAwaitReply(page, 'Turn B1: any sign of the reef?');
            await sendMessageAndAwaitReply(page, 'Turn B2: mark the second breaker?');

            const dialog = await openMergeDialogViaUI(page);
            await addSourceToMerge(page, dialog, chatAId);
            await addSourceToMerge(page, dialog, chatBId);
            const mergedName = 'merged-db';
            await submitMergeDialog(page, dialog, mergedName);
            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                mergedName,
                { timeout: 15_000 },
            );

            const messageBubbles = page.locator('#chat .mes');
            await expect(messageBubbles).toHaveCount(10);
            const messages = await page.locator('#chat .mes .mes_text').allInnerTexts();
            expect(messages).toHaveLength(10);
            expect(messages[1]).toContain('Turn A1');
            expect(messages[2]).toContain('Reply A1');
            expect(messages[3]).toContain('Turn A2');
            expect(messages[4]).toContain('Reply A2');
            expect(messages[6]).toContain('Turn B1');
            expect(messages[7]).toContain('Reply B1');
            expect(messages[8]).toContain('Turn B2');
            expect(messages[9]).toContain('Reply B2');

            const chatLength = await page.evaluate(() => window.Luker.getContext().chat?.length);
            expect(chatLength, 'ctx.chat should match the rendered bubble count').toBe(10);
        } finally {
            await mock.stop();
        }
    });
});
