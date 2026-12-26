// Media GC delete prompts: chat delete preview/cancel/skip/confirm and character delete shared-folder guards.

import { test, expect } from '../../harness/playwright.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    openOptionsAndClick,
    acceptTopmostPopup,
    closeRightNavDrawer,
} from '../_lib/page.js';
import { clickCharacterCard, dismissAnyPopup, openCharacterEditPanel, writeEmbeddedCharacter } from '../character/_helpers.js';
import { deleteSelectedCharacter } from '../_lib/ui-character.js';

const ASH_NAME = 'Ash the Cartographer';
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const LARGE_PNG = resolve(REPO_ROOT, 'default/content/backgrounds/landscape beach day.png');

function appendImageToLastMessage(chatPath, imageUrl) {
    const lines = readFileSync(chatPath, 'utf8').split('\n').filter(Boolean);
    const lastIndex = lines.length - 1;
    const message = JSON.parse(lines[lastIndex]);
    message.mes = `${message.mes}\n<img src="${imageUrl}" alt="e2e">`;
    lines[lastIndex] = JSON.stringify(message);
    writeFileSync(chatPath, lines.join('\n') + '\n');
}

test.describe.serial('media deletion reclaim prompts', () => {
    test('chat delete offers preview with cancel, skip, and confirmed deletion', async ({ page, resources }) => {
        const mock = await startMockLLM({
            scriptedReplies: ['*Ash logs the reading without looking up.* "Noted. The reef is quiet enough tonight."'],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'media-gc-chat-delete' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, ASH_NAME);
            await sendMessageAndAwaitReply(page, 'Log tonight\'s tide reading.');

            const { chatId, avatarDir } = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId(),
                    avatarDir: String(ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, ''),
                };
            });
            expect(chatId).toBeTruthy();

            const chatPath = resolve(server.dataRoot, 'default-user', 'chats', avatarDir, `${chatId}.jsonl`);
            const imageUrl = `/user/images/${ASH_NAME}/first.png`;
            const imagePath = resolve(server.dataRoot, 'default-user', 'user', 'images', ASH_NAME, 'first.png');
            await expect.poll(() => existsSync(chatPath), { timeout: 15_000 }).toBe(true);
            await expect.poll(() => readFileSync(chatPath, 'utf8').includes('Log tonight'), { timeout: 15_000 }).toBe(true);
            mkdirSync(resolve(server.dataRoot, 'default-user', 'user', 'images', ASH_NAME), { recursive: true });
            writeFileSync(imagePath, readFileSync(LARGE_PNG));
            appendImageToLastMessage(chatPath, imageUrl);

            // Cancel: dialog opens, chat + image stay.
            await openOptionsAndClick(page, 'option_close_chat');
            let row = page.locator(`.recentChat[data-file="${chatId}"]`);
            await row.waitFor({ state: 'visible', timeout: 15_000 });
            await row.locator('.deleteChat').click();
            await acceptTopmostPopup(page);
            await expect(page.locator('.mediaDeletionDialog')).toBeVisible();

            await expect(page.locator('.mediaDeletionSelectedCount')).toHaveText('Selected: 1');
            await page.locator('.mediaDeletionThumb').first().click();
            const previewImg = page.locator('.popup:visible .popup-content > img').last();
            await previewImg.waitFor({ state: 'visible', timeout: 15_000 });
            const previewFits = await previewImg.evaluate((img) => {
                const rect = img.getBoundingClientRect();
                return rect.width <= window.innerWidth && rect.height <= window.innerHeight;
            });
            expect(previewFits).toBe(true);
            await page.keyboard.press('Escape');
            await expect(page.locator('.popup:visible .popup-content > img')).toHaveCount(0);

            await page.locator('.mediaDeletionCancel').click();
            await expect(page.locator('.mediaDeletionDialog')).toBeHidden();
            expect(existsSync(chatPath)).toBe(true);
            expect(existsSync(imagePath)).toBe(true);

            // Skip: chat goes, image stays.
            row = page.locator(`.recentChat[data-file="${chatId}"]`);
            await row.locator('.deleteChat').click();
            await acceptTopmostPopup(page);
            await expect(page.locator('.mediaDeletionDialog')).toBeVisible();
            await page.locator('.mediaDeletionSkip').click();
            await expect.poll(() => existsSync(chatPath), { timeout: 15_000 }).toBe(false);
            expect(existsSync(imagePath)).toBe(true);

            // Confirmed deletion: second chat + second image both go.
            await selectCharacterByName(page, ASH_NAME);
            await sendMessageAndAwaitReply(page, 'One more reading before the watch ends.');
            const second = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId(),
                    avatarDir: String(ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, ''),
                };
            });
            const secondChatPath = resolve(server.dataRoot, 'default-user', 'chats', second.avatarDir, `${second.chatId}.jsonl`);
            const secondImageUrl = `/user/images/${ASH_NAME}/second.png`;
            const secondImagePath = resolve(server.dataRoot, 'default-user', 'user', 'images', ASH_NAME, 'second.png');
            await expect.poll(() => existsSync(secondChatPath) && readFileSync(secondChatPath, 'utf8').includes('One more reading'), { timeout: 15_000 }).toBe(true);
            writeFileSync(secondImagePath, Buffer.alloc(4_096));
            appendImageToLastMessage(secondChatPath, secondImageUrl);

            await openOptionsAndClick(page, 'option_close_chat');
            row = page.locator(`.recentChat[data-file="${second.chatId}"]`);
            await row.waitFor({ state: 'visible', timeout: 15_000 });
            await row.locator('.deleteChat').click();
            await acceptTopmostPopup(page);
            await expect(page.locator('.mediaDeletionDialog .mediaDeletionItemCheckbox')).toHaveCount(1);
            await page.locator('.mediaDeletionConfirm').click();
            await expect.poll(() => existsSync(secondChatPath), { timeout: 15_000 }).toBe(false);
            await expect.poll(() => existsSync(secondImagePath), { timeout: 15_000 }).toBe(false);
        } finally {
            await mock?.stop();
        }
    });

    test('character delete with a same-name card keeps shared folders and lists chat references', async ({ page, resources }) => {
        const mock = await startMockLLM({
            scriptedReplies: ['*Ash sets the logbook down.* "The page is turned. Speak plainly."'],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'media-gc-char-shared' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'ash-copy.png' });

            const userRoot = resolve(server.dataRoot, 'default-user');
            mkdirSync(resolve(userRoot, 'user', 'images', ASH_NAME), { recursive: true });
            mkdirSync(resolve(userRoot, 'characters', ASH_NAME), { recursive: true });
            writeFileSync(resolve(userRoot, 'user', 'images', ASH_NAME, 'referenced.png'), Buffer.alloc(2_048));
            writeFileSync(resolve(userRoot, 'user', 'images', ASH_NAME, 'unreferenced.png'), Buffer.alloc(3_072));
            writeFileSync(resolve(userRoot, 'characters', ASH_NAME, 'happy.png'), Buffer.alloc(1_024));

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, { avatar: 'ash-the-cartographer.png' });
            await closeRightNavDrawer(page);
            await sendMessageAndAwaitReply(page, 'Log the reef before the lantern dies.');

            const { chatId, avatarDir } = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId(),
                    avatarDir: String(ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, ''),
                };
            });
            const chatPath = resolve(server.dataRoot, 'default-user', 'chats', avatarDir, `${chatId}.jsonl`);
            await expect.poll(() => existsSync(chatPath) && readFileSync(chatPath, 'utf8').includes('Log the reef'), { timeout: 15_000 }).toBe(true);

            appendImageToLastMessage(chatPath, `/user/images/${ASH_NAME}/referenced.png`);

            await openOptionsAndClick(page, 'option_close_chat');
            await clickCharacterCard(page, { avatar: 'ash-the-cartographer.png' });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await deleteSelectedCharacter(page);

            const dialog = page.locator('.mediaDeletionDialog');
            await expect(dialog).toBeVisible();
            await expect(dialog.locator('.mediaDeletionNotes')).toContainText('shared');
            await expect(dialog.locator('.mediaDeletionItemCheckbox')).toHaveCount(1);
            await expect(dialog.locator('.mediaDeletionItemCheckbox[data-path$="referenced.png"]')).toBeVisible();
            await page.locator('.mediaDeletionConfirm').click();

            await expect.poll(() => existsSync(resolve(userRoot, 'user', 'images', ASH_NAME, 'referenced.png')), { timeout: 15_000 }).toBe(false);
            expect(existsSync(resolve(userRoot, 'user', 'images', ASH_NAME, 'unreferenced.png'))).toBe(true);
            expect(existsSync(resolve(userRoot, 'characters', ASH_NAME, 'happy.png'))).toBe(true);
            expect(existsSync(resolve(userRoot, 'characters', 'ash-copy.png'))).toBe(true);
        } finally {
            await mock?.stop();
        }
    });

    test('character delete without associated media keeps the plain confirm flow', async ({ page, resources }) => {
        const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'media-gc-char-plain' });
        markOnboarded({ dataRoot: server.dataRoot });
        const userRoot = resolve(server.dataRoot, 'default-user');
        const cardPath = resolve(userRoot, 'characters', 'bryn.png');
        writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: 'bryn.png', overrides: { name: 'Bryn the Watcher' } });

        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, 'Bryn the Watcher');
        await dismissAnyPopup(page);
        await openCharacterEditPanel(page);
        await deleteSelectedCharacter(page);

        await expect.poll(() => existsSync(cardPath), { timeout: 15_000 }).toBe(false);
        await expect(page.locator('.mediaDeletionDialog')).toHaveCount(0);
    });
});
