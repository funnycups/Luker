import fs, { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    reloadAndAwait,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    branchFromMessageViaUI,
    openOptionsAndClick,
    getChatSnapshot,
    getRenderedChatTexts,
} from '../_lib/page.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';
import { write as writePngCard, read as readPngCard } from '../../../src/character-card-parser.js';

const ASH_AVATAR = 'ash-the-cartographer.png';

async function bootManagementScenario(scope, {
    batchKey = 'chat',
    scenarioId,
    scriptedReplies,
    extraConfig,
}) {
    const mock = await startMockLLM({ scriptedReplies });
    const server = await startServer({
        scope,
        batchKey,
        scenarioId,
        ...(extraConfig ? { extraConfig } : {}),
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function navigateBackToCharacterList(page) {
    await page.evaluate(() => {
        const i = document.querySelector('#rightNavDrawerIcon');
        if (i?.classList.contains('closedIcon')) {
            const toggle = i.closest('.drawer-toggle') || i;
            toggle?.click();
        }
        const btn = document.querySelector('#rm_button_characters');
        if (btn) btn.click();
    });
    await page.locator('#rm_print_characters_block').waitFor({ state: 'visible', timeout: 5_000 });
}

async function fetchRecent(page) {
    return page.evaluate(async () => {
        const ctx = window.Luker.getContext();
        const headers = ctx.getRequestHeaders?.() || { 'Content-Type': 'application/json' };
        const res = await fetch('/api/chats/recent', {
            method: 'POST',
            headers,
            body: JSON.stringify({ pinned: [], max: 50 }),
        });
        return res.ok ? res.json() : [];
    });
}

async function openManageChats(page) {
    await openOptionsAndClick(page, 'option_select_chat');
    await page.locator('#select_chat_popup .select_chat_block_wrapper').first()
        .waitFor({ state: 'visible', timeout: 10_000 });
}

async function closeManageChats(page) {
    await page.locator('#select_chat_cross').click();
    await page.locator('#shadow_select_chat_popup').waitFor({ state: 'hidden', timeout: 5000 });
}

async function deleteMessageRealUI(page, mesid) {
    const mes = page.locator(`.mes[mesid="${mesid}"]`);
    await mes.waitFor({ state: 'visible', timeout: 10_000 });
    await mes.hover();
    await mes.locator('.mes_edit').first().click();
    await mes.locator('.mes_edit_delete').first().waitFor({ state: 'visible', timeout: 5000 });

    const deletePromise = page.evaluate(() => new Promise((resDel, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('delete timeout')), 20_000);
        const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_DELETED, (len) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_DELETED, off); } catch { /* ignore */ }
            resDel(len);
        });
    }));

    await mes.locator('.mes_edit_delete').first().click();

    await page.waitForFunction(() => {
        return Array.from(document.querySelectorAll('dialog.popup')).some(d => d.hasAttribute('open'));
    }, null, { timeout: 2000 }).catch(() => {});
    await page.evaluate(() => {
        const openDlg = Array.from(document.querySelectorAll('dialog.popup')).reverse().find(d => d.hasAttribute('open'));
        if (openDlg) {
            const ok = openDlg.querySelector('.popup-button-ok');
            if (ok) ok.click();
        }
    });
    await deletePromise;
}

async function waitForGenerationIdle(page) {
    await page.waitForFunction(() => {
        const stop = document.querySelector('#mes_stop');
        const send = document.querySelector('#send_but');
        const stopHidden = !stop || getComputedStyle(stop).display === 'none';
        const sendVisible = Boolean(send) && !send.classList.contains('displayNone') && getComputedStyle(send).display !== 'none';
        return stopHidden && sendVisible;
    }, null, { timeout: 30_000 });
}

function listCharChats(dataRoot, avatarFile) {
    const dir = resolve(dataRoot, 'default-user', 'chats', avatarFile.replace(/\.png$/, ''));
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort();
}

test.describe('chat management, branching, backups, and pointer regression', () => {
    test('branching from turn 2 copies prefix and leaves original chat intact across restart', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'branch',
            scriptedReplies: [
                '*Seraphina nods.* "Reply 1: the chart is fresh as of yesterday."',
                '*Seraphina taps the corner.* "Reply 2: the eastern reef looks calm."',
                '*Seraphina frowns.* "Reply 3: but the south is restless."',
                '*Seraphina sets the brass spyglass down.* "Reply 4: I do not like the look of the southern stretch."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await sendMessageAndAwaitReply(page, 'Turn 1: chart fresh?');
            await sendMessageAndAwaitReply(page, 'Turn 2: east?');
            await sendMessageAndAwaitReply(page, 'Turn 3: south?');
            await sendMessageAndAwaitReply(page, 'Turn 4: any worry?');

            const renderedBefore = await getRenderedChatTexts(page);
            const beforeBranch = await getChatSnapshot(page);
            const originalChatId = beforeBranch.chatId;
            const originalLen = beforeBranch.length;
            expect(originalLen).toBeGreaterThanOrEqual(8);
            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, '');
            });
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const filesBefore = readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
            expect(filesBefore).toHaveLength(1);

            const branchAt = renderedBefore.findIndex(t => /Reply 2/.test(t || ''));
            expect(branchAt).toBeGreaterThanOrEqual(0);

            await branchFromMessageViaUI(page, branchAt);
            await page.waitForFunction((origId) => {
                const ctx = window.Luker.getContext();
                const cur = ctx.getCurrentChatId?.();
                return cur && cur !== origId;
            }, originalChatId, { timeout: 15_000 });
            await page.waitForTimeout(500);

            const renderedInBranch = await getRenderedChatTexts(page);
            expect(renderedInBranch, `branch chat should have prefix up to and including msg ${branchAt}`).toHaveLength(branchAt + 1);
            expect(renderedInBranch.some(t => /Reply 1/.test(t))).toBe(true);
            expect(renderedInBranch.some(t => /Reply 2/.test(t))).toBe(true);
            expect(renderedInBranch.some(t => /Reply 3/.test(t))).toBe(false);
            expect(renderedInBranch.some(t => /Reply 4/.test(t))).toBe(false);

            const inBranch = await getChatSnapshot(page);
            const branchChatId = inBranch.chatId;
            expect(branchChatId).not.toBe(originalChatId);
            expect(inBranch).toHaveLength(branchAt + 1);
            expect(inBranch.metadata?.main_chat).toBe(originalChatId);

            const filesAfter = readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
            expect(filesAfter, `expected 2 chat files (original + branch); got ${JSON.stringify(filesAfter)}`).toHaveLength(2);

            const origPath = resolve(chatsDir, `${originalChatId}.jsonl`);
            const origLines = readFileSync(origPath, 'utf8').trim().split('\n');
            expect(origLines.length, 'original chat file lines should NOT be truncated by branch').toBeGreaterThanOrEqual(originalLen);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 15_000 });

            const switched = await page.evaluate(async (origId) => {
                const ctx = window.Luker.getContext();
                const fn = ctx.openCharacterChat || (await import('/script.js')).openCharacterChat;
                await fn(origId);
                return ctx.getCurrentChatId?.();
            }, originalChatId);
            expect(switched).toBe(originalChatId);
            await page.waitForFunction(({ id, len }) => {
                const ctx = window.Luker.getContext();
                return ctx.getCurrentChatId?.() === id && document.querySelectorAll('#chat .mes').length >= len;
            }, { id: originalChatId, len: originalLen }, { timeout: 10_000 });

            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter, 'original chat must retain all 4 turns post-restart').toHaveLength(originalLen);
            expect(renderedAfter.some(t => /Reply 3/.test(t))).toBe(true);
            expect(renderedAfter.some(t => /Reply 4/.test(t))).toBe(true);

            const after = await getChatSnapshot(page);
            expect(after).toHaveLength(originalLen);
            expect(after.messages.some(m => /Reply 3/.test(m.mes || ''))).toBe(true);
            expect(after.messages.some(m => /Reply 4/.test(m.mes || ''))).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('renaming a chat via Manage Chat Files updates disk file and recent index', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'rename',
            scriptedReplies: [
                '*Seraphina cleans the spyglass with the heel of her palm.* "Reply 1: I will be ready when the wind drops."',
            ],
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await sendMessageAndAwaitReply(page, 'Tell me when you will be ready.');

            const originalChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(originalChatId).toBeTruthy();

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, '');
            });
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const filesBefore = readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
            expect(filesBefore).toContain(`${originalChatId}.jsonl`);

            const newName = 'bryn-headland-night-watch';

            await openOptionsAndClick(page, 'option_select_chat');
            const row = page.locator('.select_chat_block_wrapper', { has: page.locator('.select_chat_block_filename', { hasText: originalChatId }) }).first();
            await row.waitFor({ state: 'visible', timeout: 10_000 });
            await row.locator('.renameChatButton').click();

            const popup = page.locator('dialog.popup[open]').last();
            const popupInput = popup.locator('.popup-input').last();
            await popupInput.waitFor({ state: 'visible', timeout: 5000 });
            await popupInput.fill(newName);
            await popup.locator('.popup-button-ok').click();

            await page.waitForFunction((expected) => {
                return window.Luker.getContext().getCurrentChatId() === expected;
            }, newName, { timeout: 15_000 });
            await page.waitForTimeout(800);

            const filesAfter = readdirSync(chatsDir).filter(f => f.endsWith('.jsonl'));
            expect(filesAfter, `disk rename should produce new filename; got ${JSON.stringify(filesAfter)}`)
                .toContain(`${newName}.jsonl`);
            expect(filesAfter, 'original filename should be gone after rename')
                .not.toContain(`${originalChatId}.jsonl`);

            const recent = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const res = await fetch('/api/chats/recent', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ctx.getRequestHeaders?.()?.['X-CSRF-Token'] || '' },
                    body: JSON.stringify({ pinned: [], max: 100 }),
                });
                if (!res.ok) return [];
                return res.json();
            });
            const renamedRecent = recent.find(r => r.file_name === `${newName}.jsonl` || r.file_name === newName);
            expect(renamedRecent, `recent-chats index should list renamed chat; got ${JSON.stringify(recent.map(r => r.file_name))}`).toBeTruthy();
        } finally {
            await mock.stop();
        }
    });

    test('most-recent activity moves to the top of /api/chats/recent across characters', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'recent-index',
            scriptedReplies: [
                '*Seraphina answers first.* "Reply S1."',
                '*Seraphina answers again.* "Reply S2."',
                '*Iyana folds her arms.* "Reply I1."',
                '*Seraphina speaks last.* "Reply S3."',
            ],
        });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: 'iyana-the-watchwoman.png',
            overrides: {
                name: 'Iyana the Watchwoman',
                description: 'A second watchwoman walking the eastern stretch.',
                personality: 'Reserved, careful.',
                scenario: 'Eastern watch on the Bryn headland.',
                first_mes: '*Iyana lifts a hand in greeting.*',
                mes_example: '',
                creator_notes: 'e2e fixture',
                system_prompt: '',
                post_history_instructions: '',
                talkativeness: '0.5',
                fav: false,
            },
        });
        try {
            await awaitMainUI(page, server.baseURL);

            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await sendMessageAndAwaitReply(page, 'Seraphina turn 1: open the watch.');
            await sendMessageAndAwaitReply(page, 'Seraphina turn 2: hold steady.');

            await navigateBackToCharacterList(page);
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters.some(c => c?.name === 'Iyana the Watchwoman');
            }, { timeout: 10_000 });

            await selectCharacterByName(page, 'Iyana the Watchwoman');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await sendMessageAndAwaitReply(page, 'Iyana turn 1: take the next shift.');

            const recentAfterIyana = await fetchRecent(page);
            expect(recentAfterIyana.length).toBeGreaterThanOrEqual(2);
            expect(
                recentAfterIyana[0].avatar,
                `expected Iyana to be most-recent; got ${JSON.stringify(recentAfterIyana.map(r => r.avatar))}`,
            ).toContain('iyana-the-watchwoman');

            await navigateBackToCharacterList(page);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await sendMessageAndAwaitReply(page, 'Seraphina turn 3: returning to the chart.');

            const recentAfterSeraphina = await fetchRecent(page);
            expect(
                recentAfterSeraphina[0].avatar,
                `expected Seraphina back at the top; got ${JSON.stringify(recentAfterSeraphina.map(r => r.avatar))}`,
            ).toMatch(/default_seraphina|Seraphina/i);
            const avatars = recentAfterSeraphina.map(r => r.avatar);
            expect(avatars.some(a => /default_seraphina/i.test(a))).toBe(true);
            expect(avatars.some(a => /iyana-the-watchwoman/.test(a))).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('Export and Import via Manage Chat Files preserves turns across characters and restart', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'export-import',
            scriptedReplies: [
                '*Seraphina answers with the brisk patience of a watchwoman.* "Roundtrip reply A."',
                '*Seraphina half-smiles.* "Roundtrip reply B."',
                '*Seraphina folds her arms.* "Roundtrip reply C."',
            ],
        });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: 'iyana-the-watchwoman.png',
            overrides: {
                name: 'Iyana the Watchwoman',
                description: 'A second watchwoman who walks the eastern stretch of the Bryn headland. Quiet, careful, used to keeping silent vigils.',
                personality: 'Reserved and steady; keeps her hands in her sleeves.',
                scenario: 'You are sharing the eastern watch with Iyana.',
                first_mes: '*Iyana lifts a hand in greeting and does not speak first.*',
                mes_example: '',
                creator_notes: 'e2e fixture',
                system_prompt: '',
                post_history_instructions: '',
                talkativeness: '0.5',
                fav: false,
            },
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters.some(c => c?.name === 'Iyana the Watchwoman');
            }, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'Roundtrip turn A.');
            await sendMessageAndAwaitReply(page, 'Roundtrip turn B.');
            await sendMessageAndAwaitReply(page, 'Roundtrip turn C.');

            const chatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId?.());
            expect(chatId).toBeTruthy();

            await openManageChats(page);
            const row = page.locator('.select_chat_block_wrapper', { has: page.locator('.select_chat_block_filename', { hasText: chatId }) }).first();
            await row.waitFor({ state: 'visible', timeout: 10_000 });

            const downloadPromise = page.waitForEvent('download', { timeout: 15_000 });
            await row.locator('.exportRawChatButton').click();
            const download = await downloadPromise;
            const downloadPath = await download.path();
            expect(downloadPath, 'download should land on disk').toBeTruthy();
            const exportedJsonl = readFileSync(downloadPath, 'utf8');
            expect(exportedJsonl.split('\n').length).toBeGreaterThan(3);
            expect(exportedJsonl).toContain('Roundtrip turn A');
            expect(exportedJsonl).toContain('Roundtrip reply A');

            await closeManageChats(page);

            await navigateBackToCharacterList(page);
            await selectCharacterByName(page, 'Iyana the Watchwoman');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await openManageChats(page);
            const iyanaChatsDir = resolve(server.dataRoot, 'default-user', 'chats', 'iyana-the-watchwoman');
            const filesBeforeImport = existsSync(iyanaChatsDir)
                ? readdirSync(iyanaChatsDir).filter(f => f.endsWith('.jsonl'))
                : [];
            const importFile = page.locator('#chat_import_file');
            await importFile.setInputFiles({ name: 'roundtrip.jsonl', mimeType: 'application/x-ndjson', buffer: Buffer.from(exportedJsonl, 'utf8') });

            await page.waitForTimeout(1500);
            const filesAfterImport = readdirSync(iyanaChatsDir).filter(f => f.endsWith('.jsonl'));
            const newFiles = filesAfterImport.filter(f => !filesBeforeImport.includes(f));
            expect(newFiles, `expected exactly one new .jsonl in iyana chats after import; got ${JSON.stringify({ before: filesBeforeImport, after: filesAfterImport })}`).toHaveLength(1);
            const importedFileJsonl = newFiles[0];
            const importedFile = importedFileJsonl.replace(/\.jsonl$/, '');

            expect(existsSync(iyanaChatsDir)).toBe(true);
            expect(filesAfterImport).toContain(importedFileJsonl);

            const importedContent = readFileSync(resolve(iyanaChatsDir, importedFileJsonl), 'utf8');
            for (const tag of ['Roundtrip turn A', 'Roundtrip turn B', 'Roundtrip turn C', 'Roundtrip reply A', 'Roundtrip reply B', 'Roundtrip reply C']) {
                expect(importedContent, `${tag} should appear in imported chat`).toContain(tag);
            }

            const importedRow = page.locator('.select_chat_block_wrapper', {
                has: page.locator('.select_chat_block_filename', { hasText: importedFile }),
            }).first();
            await importedRow.locator('.select_chat_block').click();
            await page.waitForFunction((wantId) => {
                const ctx = window.Luker.getContext();
                return ctx.getCurrentChatId?.() === wantId;
            }, importedFile, { timeout: 15_000 });

            await expect.poll(async () => (await getRenderedChatTexts(page)).join('\n'))
                .toContain('Roundtrip turn A');
            await expect.poll(async () => (await getRenderedChatTexts(page)).join('\n'))
                .toContain('Roundtrip reply C');

            await server.restart();
            const stillThere = readdirSync(iyanaChatsDir).filter(f => f.endsWith('.jsonl'));
            expect(stillThere).toContain(importedFileJsonl);
            const reloadedContent = readFileSync(resolve(iyanaChatsDir, importedFileJsonl), 'utf8');
            for (const tag of ['Roundtrip turn A', 'Roundtrip reply C']) {
                expect(reloadedContent).toContain(tag);
            }

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Iyana the Watchwoman');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await openManageChats(page);
            const reopenRow = page.locator('.select_chat_block_wrapper', {
                has: page.locator('.select_chat_block_filename', { hasText: importedFile }),
            }).first();
            await reopenRow.locator('.select_chat_block').click();
            await page.waitForFunction((wantId) => {
                const ctx = window.Luker.getContext();
                return ctx.getCurrentChatId?.() === wantId;
            }, importedFile, { timeout: 15_000 });

            await expect.poll(async () => (await getRenderedChatTexts(page)).join('\n'))
                .toContain('Roundtrip turn A');
            await expect.poll(async () => (await getRenderedChatTexts(page)).join('\n'))
                .toContain('Roundtrip reply C');

            const finalSnap = await getChatSnapshot(page);
            expect(finalSnap.messages.some(m => /Roundtrip turn A/.test(m.mes || ''))).toBe(true);
            expect(finalSnap.messages.some(m => /Roundtrip reply C/.test(m.mes || ''))).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('deleting a middle message preserves earlier floor-state commits and drops shifted commits cleanly', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'mid-delete-floor-state',
            scriptedReplies: [
                '*Seraphina traces the reef line.* "Reply 1: mark the northern shoal on the chart."',
                '*Seraphina checks the barometer.* "Reply 2: the squall line is three leagues out."',
                '*Seraphina trims the wick.* "Reply 3 first swipe: keep the lantern shielded."',
                '*Seraphina adjusts the compass.* "Reply 3 second swipe: steer two points east."',
            ],
        });
        const settingsPath = resolve(server.dataRoot, 'default-user/settings.json');
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        settings.extension_settings = settings.extension_settings || {};
        settings.extension_settings.memory_graph = { ...(settings.extension_settings.memory_graph || {}), enabled: false };
        writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, null, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'What should we mark on the chart first?');
            await waitForGenerationIdle(page);
            await sendMessageAndAwaitReply(page, 'How close is the squall line?');
            await waitForGenerationIdle(page);
            await sendMessageAndAwaitReply(page, 'Which heading should we take?');
            await waitForGenerationIdle(page);

            await page.locator('.last_mes .swipe_right').click();
            await page.waitForFunction(() => {
                const texts = Array.from(document.querySelectorAll('#chat .mes .mes_text')).map(el => el.textContent || '');
                return texts.some(t => /Reply 3 second swipe/.test(t));
            }, null, { timeout: 15_000 });
            await waitForGenerationIdle(page);

            const renderedBefore = await getRenderedChatTexts(page);
            const floor1 = renderedBefore.findIndex(t => /Reply 1/.test(t || ''));
            const floor2 = renderedBefore.findIndex(t => /Reply 2/.test(t || ''));
            const floor3 = renderedBefore.findIndex(t => /Reply 3 second swipe/.test(t || ''));
            expect(floor1).toBeGreaterThanOrEqual(0);
            expect(floor2).toBeGreaterThan(floor1);
            expect(floor3).toBeGreaterThan(floor2);

            const seeded = await page.evaluate(async ({ f1, f2, f3 }) => {
                const ctx = window.Luker.getContext();
                const fsInst = await ctx.createFloorState({ namespace: 'mid_delete_probe' });
                window.__midDeleteFs = fsInst;
                const r1 = await fsInst.update(() => ({ entries: ['e1'] }), { floor: f1 });
                const r2 = await fsInst.update((s) => ({ entries: [...s.entries, 'e2'] }), { floor: f2 });
                const r3 = await fsInst.update((s) => ({ entries: [...s.entries, 'e3'] }), { floor: f3 });
                const got = await fsInst.get();
                return { ok: r1.ok && r2.ok && r3.ok, state: got.state };
            }, { f1: floor1, f2: floor2, f3: floor3 });
            expect(seeded.ok).toBe(true);
            expect(seeded.state).toEqual({ entries: ['e1', 'e2', 'e3'] });

            await deleteMessageRealUI(page, floor2);
            await page.waitForFunction(({ wantLen }) => {
                return document.querySelectorAll('#chat .mes').length === wantLen;
            }, { wantLen: renderedBefore.length - 1 }, { timeout: 10_000 });

            const afterDelete = await page.evaluate(async ({ f2 }) => {
                const ctx = window.Luker.getContext();
                const fsInst = window.__midDeleteFs;
                await fsInst.ready();
                const gotBeforeWrite = await fsInst.get();
                const logBeforeWrite = await ctx.getChatState('mid_delete_probe__floor_log');
                const orphansBeforeWrite = await ctx.getChatState('mid_delete_probe__orphans');
                const writeAfter = await fsInst.update((s) => ({ entries: [...s.entries, 'e2-rebuilt'] }), { floor: f2 });
                const gotAfterWrite = await fsInst.get();
                return {
                    stateBeforeWrite: gotBeforeWrite.state,
                    recovered: Boolean(gotBeforeWrite.recovered),
                    commitFloors: (logBeforeWrite?.state?.commits || []).map(c => c.floor),
                    orphans: orphansBeforeWrite?.state ?? null,
                    writeOk: writeAfter.ok,
                    writeReason: writeAfter.reason ?? null,
                    stateAfterWrite: gotAfterWrite.state,
                };
            }, { f2: floor2 });

            expect(afterDelete.recovered).toBe(false);
            expect(afterDelete.orphans).toBeNull();
            expect(afterDelete.commitFloors).toEqual([floor1]);
            expect(afterDelete.stateBeforeWrite).toEqual({ entries: ['e1'] });
            expect(afterDelete.writeOk).toBe(true);
            expect(afterDelete.writeReason).toBeNull();
            expect(afterDelete.stateAfterWrite).toEqual({ entries: ['e1', 'e2-rebuilt'] });

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, null, { timeout: 15_000 });

            const afterRestart = await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                const fsInst = await ctx.createFloorState({ namespace: 'mid_delete_probe' });
                const got = await fsInst.get();
                const orphans = await ctx.getChatState('mid_delete_probe__orphans');
                await fsInst.destroy();
                return {
                    ok: got.ok,
                    recovered: Boolean(got.recovered),
                    state: got.state,
                    orphans: orphans?.state ?? null,
                };
            });

            expect(afterRestart.ok).toBe(true);
            expect(afterRestart.recovered).toBe(false);
            expect(afterRestart.orphans).toBeNull();
            expect(afterRestart.state).toEqual({ entries: ['e1', 'e2-rebuilt'] });
        } finally {
            await mock.stop();
        }
    });

    test('Backups browser displays empty state, lists/views/deletes real backups, and surfaces server errors', async ({ resources, page }) => {
        const { server, mock } = await bootManagementScenario(resources, {
            scenarioId: 'chat-backups-browser',
            scriptedReplies: [
                '*Seraphina checks the harbor lantern.* "The beacon is lit and the logbook is backed up."',
            ],
            extraConfig: {
                backups: {
                    chat: {
                        throttleInterval: 0,
                    },
                },
            },
        });
        try {
            const backupsDir = path.resolve(server.dataRoot, 'default-user', 'backups');

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            fs.rmSync(backupsDir, { recursive: true, force: true });

            const backupsButton = page.locator('#select_chat_popup button.menu_button:has(.fa-box-open)');
            const backupsList = page.locator('#select_chat_popup .chatBackupsList');

            await openOptionsAndClick(page, 'option_select_chat');
            await backupsButton.waitFor({ state: 'visible', timeout: 10_000 });
            await backupsButton.click();
            await expect(backupsList).toBeVisible({ timeout: 10_000 });
            await expect(backupsList.locator('.chatBackupsListEmpty')).toBeVisible({ timeout: 10_000 });

            await backupsButton.click();
            await page.locator('#select_chat_cross').click();
            await page.locator('#select_chat_popup').waitFor({ state: 'hidden', timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'Check the harbor beacon before nightfall.');
            await expect.poll(() => {
                if (!fs.existsSync(backupsDir)) return [];
                return fs.readdirSync(backupsDir).filter(f => f.startsWith('chat_') && f.endsWith('.jsonl'));
            }, { timeout: 15_000 }).not.toHaveLength(0);

            const backupFiles = fs.readdirSync(backupsDir).filter(f => f.startsWith('chat_') && f.endsWith('.jsonl'));
            const expectedBackupName = backupFiles[0];

            await openOptionsAndClick(page, 'option_select_chat');
            await backupsButton.waitFor({ state: 'visible', timeout: 10_000 });
            await backupsButton.click();
            const item = backupsList.locator('.chatBackupsListItem', { hasText: expectedBackupName }).first();
            await expect(item).toBeVisible({ timeout: 10_000 });

            await item.locator('.fa-eye').click();
            const viewPopup = page.locator('dialog.popup[open]').last();
            const viewTextArea = viewPopup.locator('textarea[readonly]');
            await expect(viewTextArea).toBeVisible({ timeout: 10_000 });
            await expect(viewTextArea).toHaveValue(/logbook is backed up/);
            await viewPopup.locator('.popup-button-ok').click();
            await viewPopup.waitFor({ state: 'hidden', timeout: 10_000 });

            while (await backupsList.locator('.chatBackupsListItem').count() > 0) {
                const firstItem = backupsList.locator('.chatBackupsListItem').first();
                await firstItem.locator('.fa-trash').click();
                const confirmPopup = page.locator('dialog.popup[open]').last();
                await confirmPopup.locator('.popup-button-ok').click();
                await confirmPopup.waitFor({ state: 'hidden', timeout: 10_000 });
                await expect(firstItem).toHaveCount(0, { timeout: 10_000 });
            }
            await expect(backupsList.locator('.chatBackupsListEmpty')).toBeVisible({ timeout: 10_000 });
            expect(fs.readdirSync(backupsDir).filter(f => f.startsWith('chat_') && f.endsWith('.jsonl'))).toHaveLength(0);

            await backupsButton.click();
            await page.locator('#select_chat_cross').click();
            await page.locator('#select_chat_popup').waitFor({ state: 'hidden', timeout: 10_000 });

            fs.rmSync(backupsDir, { recursive: true, force: true });
            fs.writeFileSync(backupsDir, 'obstructed');
            try {
                await openOptionsAndClick(page, 'option_select_chat');
                await backupsButton.waitFor({ state: 'visible', timeout: 10_000 });
                await backupsButton.click();
                await expect(backupsList).toBeVisible({ timeout: 10_000 });
                await expect(backupsList.locator('.chatBackupsListError')).toBeVisible({ timeout: 10_000 });
                await expect(page.locator('#toast-container .toast-error').last()).toBeVisible({ timeout: 10_000 });
            } finally {
                fs.rmSync(backupsDir, { recursive: true, force: true });
                fs.mkdirSync(backupsDir, { recursive: true });
            }
        } finally {
            await mock.stop();
        }
    });

    test('opening a recent chat from welcome screen when PNG lacks .chat does not mint a phantom file', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootManagementScenario(resources, {
            batchKey: 'regression',
            scenarioId: 'recent-chat-phantom',
            scriptedReplies: [
                '*Ash sets the chart down and watches the lantern flicker once before answering.* "It will hold. The wind has chosen the cliff tonight, not us."',
            ],
        });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: ASH_AVATAR,
            overrides: { name: 'Ash the Cartographer' },
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });
            await sendMessageAndAwaitReply(page, 'The cliff path is steady tonight. I came earlier than I meant to.');

            const ashChatsAfterTurn = listCharChats(server.dataRoot, ASH_AVATAR);
            expect(ashChatsAfterTurn).toHaveLength(1);
            const realChatFile = ashChatsAfterTurn[0];
            const realChatName = realChatFile.replace(/\.jsonl$/, '');

            const pngPath = resolve(server.dataRoot, 'default-user', 'characters', ASH_AVATAR);
            const card = JSON.parse(readPngCard(readFileSync(pngPath)));
            delete card.chat;
            if (card.data) delete card.data.chat;
            writeFileSync(pngPath, writePngCard(readFileSync(pngPath), JSON.stringify(card)));

            await server.restart();

            await page.goto(server.baseURL);
            await awaitMainUI(page, server.baseURL);

            const welcomePanel = page.locator('.welcomePanel');
            await welcomePanel.waitFor({ state: 'visible', timeout: 15_000 });
            const recentEntry = welcomePanel.locator(`.recentChat:has-text("${realChatName}")`).first();
            if (!(await recentEntry.count())) {
                const welcomeText = await welcomePanel.innerText().catch(() => '<no text>');
                throw new Error(`Welcome panel did not list recent chat "${realChatName}". Panel text:\n${welcomeText}`);
            }
            await recentEntry.click({ force: true });

            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });
            await page.waitForTimeout(1500);

            const ashAfterClick = listCharChats(server.dataRoot, ASH_AVATAR);
            expect(
                ashAfterClick,
                `Opening a recent chat must not mint a new file. Got: ${JSON.stringify(ashAfterClick)}`,
            ).toEqual([realChatFile]);
        } finally {
            await mock.stop();
        }
    });

    test.describe.serial('original chat selection after branching heals persisted pointer', () => {
        let scope, server, mock;

        test.beforeAll(async ({ workerResources }) => {
            scope = await workerResources.child({ kind: 'scenario', label: 'branch-reload-recent-chat' });
            const booted = await bootManagementScenario(scope, {
                batchKey: 'regression',
                scenarioId: 'branch-reload-recent-chat',
                scriptedReplies: [
                    '*Ash studies the inked coastline.* "The western marker is still where we left it."',
                    '*Ash lowers the spyglass.* "The northern buoy still burns beyond the fog."',
                ],
                extraConfig: { performance: { lazyLoadCharacters: true } },
            });
            server = booted.server;
            mock = booted.mock;
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });
        });

        test.afterAll(async () => {
            try {
                await mock?.stop();
            } finally {
                await scope?.dispose();
            }
        });

        test('the first recent-chat click after reload opens the selected original chat', async ({ page }) => {
            test.setTimeout(120_000);

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'Check the western marker against the chart.');
            await sendMessageAndAwaitReply(page, 'Can you still see the northern buoy?');

            const original = await getChatSnapshot(page);
            const originalChatId = original.chatId;
            const rendered = await getRenderedChatTexts(page);
            const branchAt = rendered.findIndex(text => text.includes('western marker is still'));
            expect(branchAt).toBeGreaterThanOrEqual(0);
            expect(rendered.some(text => text.includes('Can you still see the northern buoy?'))).toBe(true);

            const branchPersisted = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                const body = response.request().postDataJSON();
                return body.chat && body.chat !== originalChatId;
            });
            await branchFromMessageViaUI(page, branchAt);
            const branchChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(branchChatId).not.toBe(originalChatId);
            expect((await getRenderedChatTexts(page)).some(text => text.includes('Can you still see the northern buoy?'))).toBe(false);
            const persistResponse = await branchPersisted;
            expect(persistResponse.ok()).toBe(true);
            expect(persistResponse.request().postDataJSON().chat).toBe(branchChatId);

            await page.reload();
            await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
            await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });

            const welcomePanel = page.locator('.welcomePanel');
            await welcomePanel.waitFor({ state: 'visible', timeout: 15_000 });
            const originalEntry = welcomePanel.locator(`.recentChat[data-file=${JSON.stringify(originalChatId)}]`);
            await expect(originalEntry).toHaveCount(1);
            const pointerPersisted = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                return response.request().postDataJSON()?.chat === originalChatId;
            }, { timeout: 15_000 });
            await originalEntry.click();

            await page.waitForFunction((chatId) => {
                const ctx = window.Luker.getContext();
                return ctx.getCurrentChatId() === chatId && Array.from(document.querySelectorAll('#chat .mes_text'))
                    .some(element => element.textContent.includes('Can you still see the northern buoy?'));
            }, originalChatId, { timeout: 15_000 });

            expect(await page.evaluate(() => window.Luker.getContext().getCurrentChatId())).toBe(originalChatId);
            await pointerPersisted;
        });

        test('opening the original chat heals the card pointer, so a reload auto-resumes on it', async ({ page }) => {
            test.setTimeout(120_000);

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'The western marker first, then the buoy.');
            const beforeBranch = await getChatSnapshot(page);
            const originalChatId = beforeBranch.chatId;
            const rendered = await getRenderedChatTexts(page);
            const branchAt = rendered.findIndex(text => text.includes('western marker is still'));
            expect(branchAt).toBeGreaterThanOrEqual(0);

            const branchPersisted = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                const body = response.request().postDataJSON();
                return body.chat && body.chat !== originalChatId;
            });
            await branchFromMessageViaUI(page, branchAt);
            const branchChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            const persistResponse = await branchPersisted;
            expect(persistResponse.ok()).toBe(true);
            expect(persistResponse.request().postDataJSON().chat).toBe(branchChatId);

            await page.reload();
            await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
            await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });
            const welcomePanel = page.locator('.welcomePanel');
            await welcomePanel.waitFor({ state: 'visible', timeout: 15_000 });
            const originalEntry = welcomePanel.locator(`.recentChat[data-file=${JSON.stringify(originalChatId)}]`);
            await expect(originalEntry).toHaveCount(1);
            const pointerPersistedBeforeReload = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                return response.request().postDataJSON()?.chat === originalChatId;
            }, { timeout: 15_000 });
            await originalEntry.click();

            await page.waitForFunction((chatId) => window.Luker.getContext().getCurrentChatId() === chatId, originalChatId, { timeout: 15_000 });
            await pointerPersistedBeforeReload;

            await page.reload();
            await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
            await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction((chatId) => window.Luker.getContext().getCurrentChatId() === chatId, originalChatId, { timeout: 15_000 });
        });
    });

    test('opening the character library mid-session does not revert the live chat pointer', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootManagementScenario(resources, {
            batchKey: 'regression',
            scenarioId: 'rebuild-keeps-chat-pointer',
            scriptedReplies: [
                '*Ash studies the inked coastline.* "The western marker is still where we left it."',
            ],
            extraConfig: { performance: { lazyLoadCharacters: true } },
        });
        writeEmbeddedCharacter({ dataRoot: server.dataRoot });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'Check the western marker against the chart.');

            const before = await getChatSnapshot(page);
            const originalChatId = before.chatId;
            const rendered = await getRenderedChatTexts(page);
            const branchAt = rendered.findIndex(text => text.includes('western marker is still'));
            expect(branchAt).toBeGreaterThanOrEqual(0);

            const branchPersisted = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                const body = response.request().postDataJSON();
                return body.chat && body.chat !== originalChatId;
            });
            await branchFromMessageViaUI(page, branchAt);
            const branchChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            const persistResponse = await branchPersisted;
            expect(persistResponse.ok()).toBe(true);
            expect(persistResponse.request().postDataJSON().chat).toBe(branchChatId);

            await page.reload();
            await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
            await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });
            const welcomePanel = page.locator('.welcomePanel');
            await welcomePanel.waitFor({ state: 'visible', timeout: 15_000 });
            const originalEntry = welcomePanel.locator(`.recentChat[data-file=${JSON.stringify(originalChatId)}]`);
            await expect(originalEntry).toHaveCount(1);
            await originalEntry.click();
            await page.waitForFunction((chatId) => window.Luker.getContext().getCurrentChatId() === chatId, originalChatId, { timeout: 15_000 });

            await page.locator('#rightNavDrawerIcon').click();
            await page.locator('#rm_button_characters').click();
            const ashChid = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.characters.findIndex(c => c.avatar === 'ash-the-cartographer.png');
            });
            await page.waitForFunction((chid) => {
                return document.querySelectorAll('#chat .mes').length >= 1
                    && window.Luker?.getContext?.()?.characters?.[chid] !== undefined;
            }, ashChid, { timeout: 10_000 });

            const pointerAfter = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(pointerAfter, 'character-list rebuild must not revert the opened chat pointer').toBe(originalChatId);
            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter.some(text => text.includes('Check the western marker against the chart.'))).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('renaming a non-active recent chat on welcome screen does not move the character pointer', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootManagementScenario(resources, {
            batchKey: 'regression',
            scenarioId: 'welcome-rename-pointer',
            scriptedReplies: [
                '*Ash studies the inked coastline.* "The western marker is still where we left it."',
            ],
            extraConfig: { performance: { lazyLoadCharacters: true } },
        });
        writeEmbeddedCharacter({ dataRoot: server.dataRoot });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            await sendMessageAndAwaitReply(page, 'Check the western marker against the chart.');

            const before = await getChatSnapshot(page);
            const originalChatId = before.chatId;

            const branchPersisted = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                const body = response.request().postDataJSON();
                return body.chat && body.chat !== originalChatId;
            });
            await branchFromMessageViaUI(page, 1);
            const branchChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            const persistResponse = await branchPersisted;
            expect(persistResponse.ok()).toBe(true);
            expect(persistResponse.request().postDataJSON().chat).toBe(branchChatId);
            expect(branchChatId).not.toBe(originalChatId);

            await page.reload();
            await page.waitForFunction('document.getElementById("preloader") === null', { timeout: 60_000 });
            await page.waitForFunction(() => !!window.Luker?.getContext, { timeout: 30_000 });
            const welcomePanel = page.locator('.welcomePanel');
            await welcomePanel.waitFor({ state: 'visible', timeout: 15_000 });
            const originalEntry = welcomePanel.locator(`.recentChat[data-file=${JSON.stringify(originalChatId)}]`);
            await expect(originalEntry).toHaveCount(1);

            const renamePointerWrite = page.waitForResponse((response) => {
                if (!response.url().endsWith('/api/characters/merge-attributes') || response.request().method() !== 'POST') {
                    return false;
                }
                return response.request().postDataJSON()?.chat != null;
            }, { timeout: 20_000 }).then(
                (response) => response.request().postDataJSON().chat,
                () => null,
            );

            await originalEntry.locator('.renameChat').click();
            const popup = page.locator('dialog.popup[open]').last();
            const popupInput = popup.locator('.popup-input').last();
            await popupInput.waitFor({ state: 'visible', timeout: 5_000 });
            await popupInput.fill(`${originalChatId} - Renamed`);
            await popup.locator('.popup-button-ok').click();

            await page.waitForFunction((name) => {
                return Array.from(document.querySelectorAll('.recentChat .recentChatName, .recentChat'))
                    .some(el => (el.textContent || '').includes(name));
            }, `${originalChatId} - Renamed`, { timeout: 20_000 });
            const pointerWrite = await renamePointerWrite;

            const pointerAfter = await page.evaluate((avatar) => {
                const ctx = window.Luker.getContext();
                return ctx.characters.find(c => c.avatar === avatar)?.chat;
            }, ASH_AVATAR);
            expect(pointerAfter).toBe(branchChatId);
            expect(pointerWrite, 'welcome rename must not rewrite the card pointer').not.toBe(`${originalChatId} - Renamed`);
        } finally {
            await mock.stop();
        }
    });
});
