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
    openSplitDialogViaUI,
    setSplitPoints,
    setSplitSegmentName,
    submitSplitDialog,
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

function stripDefaultSingleSwipeHydration(msg) {
    if (
        !msg
        || typeof msg !== 'object'
        || msg.is_user
        || msg.swipe_id !== 0
        || !Array.isArray(msg.swipes)
        || msg.swipes.length !== 1
        || msg.swipes[0] !== msg.mes
        || !Array.isArray(msg.swipe_info)
        || msg.swipe_info.length !== 1
    ) {
        return msg;
    }
    const [info] = msg.swipe_info;
    const infoKeys = info && typeof info === 'object' ? Object.keys(info).sort().join(',') : '';
    if (
        infoKeys !== 'extra,send_date'
        || info.send_date !== msg.send_date
        || !info.extra
        || typeof info.extra !== 'object'
        || Array.isArray(info.extra)
        || Object.keys(info.extra).length !== 0
    ) {
        return msg;
    }
    const rest = { ...msg };
    delete rest.swipe_id;
    delete rest.swipes;
    delete rest.swipe_info;
    return rest;
}

function expectBodyMatchesPreFlushSource(actualBody, preFlushBody) {
    expect(actualBody).toHaveLength(preFlushBody.length);
    for (let i = 0; i < preFlushBody.length; i++) {
        const before = preFlushBody[i];
        let normalized = actualBody[i];
        const wasUnhydrated = !Object.hasOwn(before, 'swipes')
            && !Object.hasOwn(before, 'swipe_id')
            && !Object.hasOwn(before, 'swipe_info');
        if (wasUnhydrated) {
            normalized = stripDefaultSingleSwipeHydration(normalized);
        }
        if (
            before?.extra
            && typeof before.extra === 'object'
            && !Object.hasOwn(before.extra, 'reasoning')
            && normalized?.extra
            && typeof normalized.extra === 'object'
            && normalized.extra.reasoning === ''
        ) {
            const restExtra = { ...normalized.extra };
            delete restExtra.reasoning;
            normalized = { ...normalized, extra: restExtra };
        }
        expect(normalized).toEqual(before);
    }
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

    test('split at [2, 4] writes three sibling chats with the expected slices', async ({ resources, page }) => {
        const { server, mock } = await bootMergeSplitScenario(resources, {
            scenarioId: 'split-basic',
            scriptedReplies: [
                '*Seraphina charts the swell on the parchment.* "r0: the tide is full."',
                '*Seraphina rolls a brass weight along the chart.* "r1: the wind backs to the east."',
                '*Seraphina notches a tally into the rail.* "r2: that\'s three watches gone."',
            ],
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const sourceChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(sourceChatId).toBeTruthy();
            for (let j = 0; j < 3; j++) await sendMessageAndAwaitReply(page, `u${j}: stand by for the next mark.`);

            const preLen = await page.evaluate(() => window.Luker.getContext().chat.length);
            expect(preLen, `expected 7-entry body before split; got ${preLen}`).toBe(7);

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const sourcePath = resolve(chatsDir, `${sourceChatId}.jsonl`);
            const sourceLinesBefore = readFileSync(sourcePath, 'utf-8').trim().split('\n');
            expect(sourceLinesBefore, `expected 1 header + 7 messages; got ${sourceLinesBefore.length}`).toHaveLength(8);
            const sourceBodyBefore = sourceLinesBefore.slice(1).map(l => JSON.parse(l));

            const dialog = await openSplitDialogViaUI(page, 2);
            await setSplitPoints(dialog, [2, 4]);
            await setSplitSegmentName(dialog, 0, 'part1');
            await setSplitSegmentName(dialog, 1, 'part2');
            await setSplitSegmentName(dialog, 2, 'part3');
            await takeStepScreenshot(page, '07-split-dialog-three-segments');

            await submitSplitDialog(page, dialog);

            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                sourceChatId,
                { timeout: 10_000 },
            );

            // postSplitChat flushes the active source chat via saveChatConditional()
            // before calling /api/chats/split so unsaved edits are preserved.
            const sourceLinesAfter = readFileSync(sourcePath, 'utf-8').trim().split('\n');
            expect(sourceLinesAfter).toHaveLength(8);
            const sourceBodyAfter = sourceLinesAfter.slice(1).map(l => JSON.parse(l));
            expectBodyMatchesPreFlushSource(sourceBodyAfter, sourceBodyBefore);

            const expected = [
                { name: 'part1', range: [0, 2] },
                { name: 'part2', range: [2, 4] },
                { name: 'part3', range: [4, 7] },
            ];
            for (const { name, range } of expected) {
                const partPath = resolve(chatsDir, `${name}.jsonl`);
                const lines = readFileSync(partPath, 'utf-8').trim().split('\n');
                const expectedCount = range[1] - range[0];
                expect(lines, `${name}: expected 1 header + ${expectedCount} messages; got ${lines.length}`)
                    .toHaveLength(1 + expectedCount);
                const partBody = lines.slice(1).map(l => JSON.parse(l));
                expect(partBody).toEqual(sourceBodyAfter.slice(range[0], range[1]));
                expectBodyMatchesPreFlushSource(partBody, sourceBodyBefore.slice(range[0], range[1]));
            }
        } finally {
            await mock.stop();
        }
    });

    test('split at [2, 4] then re-merge the three parts reconstructs the source body', async ({ resources, page }) => {
        const { server, mock } = await bootMergeSplitScenario(resources, {
            scenarioId: 'split-merge-roundtrip',
            scriptedReplies: [
                '*Seraphina folds the chart edge under a brass weight.* "r0: the swell is rising."',
                '*Seraphina taps the compass glass twice.* "r1: north-by-east, steady."',
                '*Seraphina lowers the spyglass onto the chart.* "r2: the reef is masked tonight."',
            ],
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const sourceChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(sourceChatId).toBeTruthy();
            for (let j = 0; j < 3; j++) await sendMessageAndAwaitReply(page, `u${j}: hold the rail steady.`);

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters[ctx.characterId].avatar.replace(/\.png$/, '');
            });
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const sourcePath = resolve(chatsDir, `${sourceChatId}.jsonl`);
            const sourceLines = readFileSync(sourcePath, 'utf-8').trim().split('\n');
            expect(sourceLines, `expected 1 header + 7 messages; got ${sourceLines.length}`).toHaveLength(8);
            const sourceBody = sourceLines.slice(1).map(l => JSON.parse(l));

            const splitDialog = await openSplitDialogViaUI(page, 2);
            await setSplitPoints(splitDialog, [2, 4]);
            await setSplitSegmentName(splitDialog, 0, 'rt-part1');
            await setSplitSegmentName(splitDialog, 1, 'rt-part2');
            await setSplitSegmentName(splitDialog, 2, 'rt-part3');
            await submitSplitDialog(page, splitDialog);

            const mergeDialog = await openMergeDialogViaUI(page);
            await addSourceToMerge(page, mergeDialog, 'rt-part1');
            await addSourceToMerge(page, mergeDialog, 'rt-part2');
            await addSourceToMerge(page, mergeDialog, 'rt-part3');
            const mergedName = 'rt-merged';
            await submitMergeDialog(page, mergeDialog, mergedName);
            await page.waitForFunction(
                (id) => window.Luker.getContext().getCurrentChatId() === id,
                mergedName,
                { timeout: 15_000 },
            );

            const sourceLinesAfter = readFileSync(sourcePath, 'utf-8').trim().split('\n');
            expect(sourceLinesAfter).toHaveLength(1 + sourceBody.length);
            const sourceBodyAfter = sourceLinesAfter.slice(1).map(l => JSON.parse(l));
            expectBodyMatchesPreFlushSource(sourceBodyAfter, sourceBody);

            const mergedPath = resolve(chatsDir, `${mergedName}.jsonl`);
            const mergedLines = readFileSync(mergedPath, 'utf-8').trim().split('\n');
            expect(mergedLines, `expected 1 header + ${sourceBody.length} messages; got ${mergedLines.length}`)
                .toHaveLength(1 + sourceBody.length);
            const mergedBody = mergedLines.slice(1).map(l => JSON.parse(l));
            expect(mergedBody).toEqual(sourceBodyAfter);
            expectBodyMatchesPreFlushSource(mergedBody, sourceBody);
        } finally {
            await mock.stop();
        }
    });
});
