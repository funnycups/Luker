import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import { deleteSelectedCharacter } from '../_lib/ui-character.js';
import {
    clickCharacterCard,
    disableTagImportPopup,
    dismissAnyPopup,
    openCharacterEditPanel,
} from '../character/_helpers.js';

let server;

function writeTestChat(dataRoot, charDir, chatName, charDisplayName) {
    const dir = resolve(dataRoot, 'default-user', 'chats', charDir);
    mkdirSync(dir, { recursive: true });
    const lines = [
        { user_name: 'User', character_name: charDisplayName, create_date: '2026-12-17@10h00m00s', chat_metadata: {} },
        { name: charDisplayName, is_user: false, is_system: false, send_date: '2026-12-17@10h00m01s', mes: `${charDisplayName} checks the harbor watch.` },
    ];
    const filePath = resolve(dir, `${chatName}.jsonl`);
    writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    return filePath;
}

function writeTestMediaFile(absPath) {
    mkdirSync(resolve(absPath, '..'), { recursive: true });
    // Minimal 1x1 PNG header bytes so asset handlers treat it as a valid image file.
    const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
    );
    writeFileSync(absPath, pngBytes);
    return absPath;
}

function attachPostRecorder(page) {
    const entries = [];
    const onRequest = (req) => {
        if (req.method() !== 'POST') return;
        entries.push({
            path: new URL(req.url()).pathname,
            headers: req.headers(),
            postData: req.postData(),
        });
    };
    page.on('request', onRequest);
    return {
        paths: () => entries.map((e) => e.path),
        lastFor: (targetPath) => entries.filter((e) => e.path === targetPath).at(-1) ?? null,
        detach: () => page.off('request', onRequest),
    };
}

test.describe.serial('Atomic character lifecycle, trash undo, and idempotency E2E', () => {
    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        server = await startServer({ scope, batchKey: 'lifecycle', scenarioId: 'atomic-delete-rename-undo' });
        markOnboarded({ dataRoot: server.dataRoot });
        disableTagImportPopup({ dataRoot: server.dataRoot });
    });

    test('deletes character with chats and media via UI with single pre-check + delete-batch and restores via Undo toast', async ({ page }) => {
        const avatar = 'Lyra.png';
        const charName = 'Lyra';
        const avatarPath = resolve(server.dataRoot, 'default-user', 'characters', avatar);
        const chatPath = writeTestChat(server.dataRoot, charName, 'Opening Watch', charName);
        const galleryPath = writeTestMediaFile(resolve(server.dataRoot, 'default-user', 'user', 'images', charName, 'lyra-portrait.png'));
        const spritePath = writeTestMediaFile(resolve(server.dataRoot, 'default-user', 'characters', charName, 'happy.png'));

        const seededAvatar = (await import('../character/_helpers.js')).writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: avatar,
            overrides: { name: charName },
        });
        expect(seededAvatar).toBe(avatar);

        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, charName);
        await dismissAnyPopup(page);
        await openCharacterEditPanel(page);

        const postRecorder = attachPostRecorder(page);

        try {
            const deleteResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/characters/delete-batch' && res.request().method() === 'POST',
            );

            await deleteSelectedCharacter(page);

            const mediaDialog = page.locator('.mediaDeletionDialog');
            await expect(mediaDialog).toBeVisible({ timeout: 10_000 });
            await page.locator('.mediaDeletionConfirm').click();
            await expect(mediaDialog).toBeHidden();

            const deleteRes = await deleteResponsePromise;
            expect(deleteRes.ok()).toBe(true);
            const deletePayload = await deleteRes.json();
            expect(typeof deletePayload.undoToken).toBe('string');
            const undoToken = deletePayload.undoToken;

            const undoButton = page.locator('.prompt-manager-toggle-undo-button');
            await expect(undoButton).toBeVisible({ timeout: 5_000 });

            // Only pre-check + delete-batch should fire; no legacy snapshot or full reload.
            const observedPostPaths = postRecorder.paths();
            expect(observedPostPaths).toContain('/api/media/deletion-candidates');
            expect(observedPostPaths).toContain('/api/characters/delete-batch');
            expect(observedPostPaths).not.toContain('/api/characters/snapshot');
            expect(observedPostPaths).not.toContain('/api/characters/all');

            // Verify card, chat, and media moved to _trash on disk and removed from UI.
            await expect(page.locator('#rm_print_characters_block .character_select', { hasText: charName })).toHaveCount(0);
            expect(existsSync(avatarPath)).toBe(false);
            expect(existsSync(chatPath)).toBe(false);
            expect(existsSync(galleryPath)).toBe(false);
            expect(existsSync(spritePath)).toBe(false);

            const trashManifestPath = resolve(server.dataRoot, '_trash', 'default-user', undoToken, 'manifest.json');
            expect(existsSync(trashManifestPath)).toBe(true);

            // Click Undo in toast and verify complete restoration on disk and in UI.
            const restoreResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/trash/restore' && res.request().method() === 'POST',
            );
            await undoButton.click();
            const restoreRes = await restoreResponsePromise;
            expect(restoreRes.ok()).toBe(true);

            await expect(page.locator('#rm_print_characters_block .character_select', { hasText: charName })).toHaveCount(1, { timeout: 10_000 });
            await expect.poll(() => existsSync(avatarPath)).toBe(true);
            await expect.poll(() => existsSync(chatPath)).toBe(true);
            await expect.poll(() => existsSync(galleryPath)).toBe(true);
            await expect.poll(() => existsSync(spritePath)).toBe(true);
            await expect.poll(() => existsSync(trashManifestPath)).toBe(false);
        } finally {
            postRecorder.detach();
        }
    });

    test('replays duplicate delete-batch POST with identical X-Idempotency-Key cleanly and purges _trash after toast commit', async ({ page }) => {
        const avatar = 'Cora.png';
        const charName = 'Cora';
        const avatarPath = resolve(server.dataRoot, 'default-user', 'characters', avatar);
        const chatPath = writeTestChat(server.dataRoot, charName, 'Harbor Ledger', charName);
        const galleryPath = writeTestMediaFile(resolve(server.dataRoot, 'default-user', 'user', 'images', charName, 'cora-map.png'));

        (await import('../character/_helpers.js')).writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: avatar,
            overrides: { name: charName },
        });

        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, charName);
        await dismissAnyPopup(page);
        await openCharacterEditPanel(page);

        const postRecorder = attachPostRecorder(page);

        try {
            const deleteResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/characters/delete-batch' && res.request().method() === 'POST',
            );
            const commitResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/trash/commit' && res.request().method() === 'POST',
                { timeout: 20_000 },
            );

            await deleteSelectedCharacter(page);
            await expect(page.locator('.mediaDeletionDialog')).toBeVisible({ timeout: 10_000 });
            await page.locator('.mediaDeletionConfirm').click();
            await expect(page.locator('.mediaDeletionDialog')).toBeHidden();

            const firstRes = await deleteResponsePromise;
            expect(firstRes.ok()).toBe(true);
            const firstPayload = await firstRes.json();
            expect(typeof firstPayload.undoToken).toBe('string');

            const capturedRequest = postRecorder.lastFor('/api/characters/delete-batch');
            expect(capturedRequest).not.toBeNull();
            const idempotencyKey = capturedRequest.headers['x-idempotency-key'];
            expect(typeof idempotencyKey).toBe('string');
            expect(idempotencyKey.length).toBeGreaterThan(0);

            const trashEntryDir = resolve(server.dataRoot, '_trash', 'default-user', firstPayload.undoToken);
            expect(existsSync(resolve(trashEntryDir, 'manifest.json'))).toBe(true);

            // Replay identical POST with the exact X-Idempotency-Key captured from the UI request.
            const replay = await page.evaluate(async ({ key, body }) => {
                const ctx = window.Luker.getContext();
                const headers = {
                    ...ctx.getRequestHeaders(),
                    'X-Idempotency-Key': key,
                };
                const res = await fetch('/api/characters/delete-batch', {
                    method: 'POST',
                    headers,
                    body,
                    cache: 'no-cache',
                });
                return {
                    status: res.status,
                    payload: await res.json(),
                };
            }, { key: idempotencyKey, body: capturedRequest.postData });

            expect(replay.status).toBe(200);
            expect(replay.payload.undoToken).toBe(firstPayload.undoToken);
            await expect(page.locator('.toast-error')).toHaveCount(0);

            // Let undo toast timer expire and commit the trash entry.
            const commitRes = await commitResponsePromise;
            expect(commitRes.ok()).toBe(true);

            await expect.poll(() => existsSync(trashEntryDir), { timeout: 10_000 }).toBe(false);
            expect(existsSync(avatarPath)).toBe(false);
            expect(existsSync(chatPath)).toBe(false);
            expect(existsSync(galleryPath)).toBe(false);
        } finally {
            postRecorder.detach();
        }
    });

    test('renames character with sprites and group membership via UI with single rename-atomic request and no manual warning popup', async ({ page }) => {
        const oldAvatar = 'Vesper.png';
        const newAvatar = 'Vespera.png';
        const oldName = 'Vesper';
        const newName = 'Vespera';

        (await import('../character/_helpers.js')).writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: oldAvatar,
            overrides: { name: oldName },
        });
        const oldSpritePath = writeTestMediaFile(resolve(server.dataRoot, 'default-user', 'characters', oldName, 'smile.png'));
        const newSpritePath = resolve(server.dataRoot, 'default-user', 'characters', newName, 'smile.png');

        const groupId = 'grp-harbor';
        const groupChatId = 'harbor-council';
        const groupsDir = resolve(server.dataRoot, 'default-user', 'groups');
        const groupChatsDir = resolve(server.dataRoot, 'default-user', 'group chats');
        mkdirSync(groupsDir, { recursive: true });
        mkdirSync(groupChatsDir, { recursive: true });

        const groupFilePath = resolve(groupsDir, `${groupId}.json`);
        writeFileSync(groupFilePath, JSON.stringify({
            id: groupId,
            name: 'Harbor Council',
            members: [oldAvatar, 'default_Seraphina.png'],
            disabled_members: [],
            chats: [groupChatId],
            chat_id: groupChatId,
        }, null, 2), 'utf8');

        const groupChatPath = resolve(groupChatsDir, `${groupChatId}.jsonl`);
        writeFileSync(groupChatPath, [
            { user_name: 'User', character_name: 'Harbor Council', create_date: '2026-12-17@10h00m00s', chat_metadata: {} },
            { name: oldName, is_user: false, is_system: false, original_avatar: oldAvatar, force_avatar: `characters/${oldAvatar}`, mes: 'Report from the east jetty.' },
        ].map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

        await awaitMainUI(page, server.baseURL);
        await clickCharacterCard(page, oldName);
        await dismissAnyPopup(page);
        await openCharacterEditPanel(page);

        const postRecorder = attachPostRecorder(page);

        try {
            await expect(page.locator('#char-management-dropdown')).toBeVisible();
            const renameIdx = await page.locator('#char-management-dropdown option').evaluateAll(
                (options) => options.findIndex((o) => o.id === 'renameCharButton'),
            );
            expect(renameIdx).toBeGreaterThanOrEqual(0);
            await page.locator('#char-management-dropdown').selectOption({ index: renameIdx });

            // 1. Enter new name in input popup.
            const nameDialog = page.locator('dialog.popup[open]').last();
            await expect(nameDialog.locator('.popup-input')).toBeVisible({ timeout: 5_000 });
            await nameDialog.locator('.popup-input').fill(newName);
            await nameDialog.locator('.popup-button-ok').click();

            // 2. Confirm updating past chats and await single POST /api/characters/rename-atomic.
            const pastChatsConfirm = page.locator('dialog.popup[open]').last();
            await expect(pastChatsConfirm).toBeVisible({ timeout: 5_000 });

            const renameResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/characters/rename-atomic' && res.request().method() === 'POST',
            );
            await pastChatsConfirm.locator('.popup-button-ok').click();
            const renameRes = await renameResponsePromise;
            expect(renameRes.ok()).toBe(true);

            await expect(page.locator('.toast-success', { hasText: 'Character renamed' })).toBeVisible({ timeout: 10_000 });
            // Zero manual-rename warning popup.
            await expect(page.locator('dialog.popup[open]')).toHaveCount(0);
            await expect(page.locator('.toast-error')).toHaveCount(0);

            const observedRenamePosts = postRecorder.paths();
            expect(observedRenamePosts.filter((p) => p === '/api/characters/rename-atomic')).toHaveLength(1);
            expect(observedRenamePosts).not.toContain('/api/characters/rename');
            expect(observedRenamePosts).not.toContain('/api/chats/rename-character');
            expect(observedRenamePosts).not.toContain('/api/groups/edit');

            // Verify card, sprites, group membership, and group chat messages updated on disk.
            await expect.poll(() => existsSync(resolve(server.dataRoot, 'default-user', 'characters', oldAvatar))).toBe(false);
            await expect.poll(() => existsSync(resolve(server.dataRoot, 'default-user', 'characters', newAvatar))).toBe(true);
            await expect.poll(() => existsSync(oldSpritePath)).toBe(false);
            await expect.poll(() => existsSync(newSpritePath)).toBe(true);

            const updatedGroup = JSON.parse(readFileSync(groupFilePath, 'utf8'));
            expect(updatedGroup.members).toContain(newAvatar);
            expect(updatedGroup.members).not.toContain(oldAvatar);

            const updatedGroupLines = readFileSync(groupChatPath, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
            expect(updatedGroupLines[1].name).toBe(newName);
            expect(updatedGroupLines[1].original_avatar).toBe(newAvatar);
        } finally {
            postRecorder.detach();
        }
    });
});
