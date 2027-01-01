import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { write as writePngCard } from '../../../src/character-card-parser.js';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import { deleteSelectedCharacter } from '../_lib/ui-character.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

let server;

function seedInitialSettings(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    mkdirSync(userDir, { recursive: true });
    const settingsPath = resolve(userDir, 'settings.json');
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), settingsPath);
    markOnboarded({ dataRoot });
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.power_user = s.power_user || {};
    s.power_user.tag_import_setting = 2;
    delete s.power_user.import_card_tags;
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));
}

function writeEmbeddedCharacter({ dataRoot, avatarFile, name }) {
    const charsDir = resolve(dataRoot, 'default-user', 'characters');
    mkdirSync(charsDir, { recursive: true });
    const seedBytes = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
    const card = {
        name,
        description: `${name} watches the Bryn harbor beacon.`,
        personality: 'Steady and observant.',
        scenario: 'Night watch at the east jetty.',
        first_mes: `*${name} adjusts the brass lantern.* "The tide is turning."`,
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: 'luker-e2e',
        character_version: '1.0',
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description: `${name} watches the Bryn harbor beacon.`,
            personality: 'Steady and observant.',
            scenario: 'Night watch at the east jetty.',
            first_mes: `*${name} adjusts the brass lantern.* "The tide is turning."`,
            mes_example: '',
            creator_notes: '',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: [],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {},
        },
    };
    writeFileSync(resolve(charsDir, avatarFile), writePngCard(seedBytes, JSON.stringify(card)));
}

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
    const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
    );
    writeFileSync(absPath, pngBytes);
    return absPath;
}

async function selectCharacterForEditingViaUI(page, name) {
    const drawerIcon = page.locator('#rightNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    if (await drawerIcon.evaluate(el => el.classList.contains('closedIcon'))) {
        await drawerIcon.click();
    }
    await page.waitForFunction(() => {
        const drawer = document.getElementById('right-nav-panel');
        if (!drawer || !drawer.classList.contains('openDrawer')) return false;
        const animations = typeof drawer.getAnimations === 'function' ? drawer.getAnimations() : [];
        return animations.every((anim) => anim.playState !== 'running');
    }, undefined, { timeout: 10_000 });

    const listBlock = page.locator('#rm_print_characters_block');
    if (!(await listBlock.isVisible())) {
        await page.locator('#rm_button_characters').click();
        await listBlock.waitFor({ state: 'visible', timeout: 10_000 });
    }

    const card = listBlock.locator('.character_select', { hasText: name }).first();
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.scrollIntoViewIfNeeded();
    await card.click();

    await expect(page.locator('#rm_ch_create_block')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#description_textarea')).toBeVisible({ timeout: 10_000 });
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

test.describe.serial('Atomic character lifecycle and trash undo UI E2E', () => {
    let lyraPaths;
    let coraPaths;
    let vesperPaths;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        const dataDir = await scope.directory('atomic-delete-rename-undo-seed');
        seedInitialSettings(dataDir.path);

        // Seed Lyra (delete + Undo restore).
        writeEmbeddedCharacter({ dataRoot: dataDir.path, avatarFile: 'Lyra.png', name: 'Lyra' });
        lyraPaths = {
            avatarPath: resolve(dataDir.path, 'default-user', 'characters', 'Lyra.png'),
            chatPath: writeTestChat(dataDir.path, 'Lyra', 'Opening Watch', 'Lyra'),
            galleryPath: writeTestMediaFile(resolve(dataDir.path, 'default-user', 'user', 'images', 'Lyra', 'lyra-portrait.png')),
            spritePath: writeTestMediaFile(resolve(dataDir.path, 'default-user', 'characters', 'Lyra', 'happy.png')),
        };

        // Seed Cora (delete + Undo toast expiration commit).
        writeEmbeddedCharacter({ dataRoot: dataDir.path, avatarFile: 'Cora.png', name: 'Cora' });
        coraPaths = {
            avatarPath: resolve(dataDir.path, 'default-user', 'characters', 'Cora.png'),
            chatPath: writeTestChat(dataDir.path, 'Cora', 'Harbor Ledger', 'Cora'),
            galleryPath: writeTestMediaFile(resolve(dataDir.path, 'default-user', 'user', 'images', 'Cora', 'cora-map.png')),
        };

        // Seed Vesper (atomic rename with sprites + group membership).
        writeEmbeddedCharacter({ dataRoot: dataDir.path, avatarFile: 'Vesper.png', name: 'Vesper' });
        const groupsDir = resolve(dataDir.path, 'default-user', 'groups');
        const groupChatsDir = resolve(dataDir.path, 'default-user', 'group chats');
        mkdirSync(groupsDir, { recursive: true });
        mkdirSync(groupChatsDir, { recursive: true });
        const groupFilePath = resolve(groupsDir, 'grp-harbor.json');
        writeFileSync(groupFilePath, JSON.stringify({
            id: 'grp-harbor',
            name: 'Harbor Council',
            members: ['Vesper.png', 'default_Seraphina.png'],
            disabled_members: [],
            chats: ['harbor-council'],
            chat_id: 'harbor-council',
        }, null, 2), 'utf8');
        const groupChatPath = resolve(groupChatsDir, 'harbor-council.jsonl');
        writeFileSync(groupChatPath, [
            { user_name: 'User', character_name: 'Harbor Council', create_date: '2026-12-17@10h00m00s', chat_metadata: {} },
            { name: 'Vesper', is_user: false, is_system: false, original_avatar: 'Vesper.png', force_avatar: 'characters/Vesper.png', mes: 'Report from the east jetty.' },
        ].map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

        vesperPaths = {
            oldSpritePath: writeTestMediaFile(resolve(dataDir.path, 'default-user', 'characters', 'Vesper', 'smile.png')),
            newSpritePath: resolve(dataDir.path, 'default-user', 'characters', 'Vespera', 'smile.png'),
            groupFilePath,
            groupChatPath,
        };

        server = await startServer({
            scope,
            batchKey: 'lifecycle',
            scenarioId: 'atomic-delete-rename-undo',
            data: dataDir,
        });
    });

    test('deletes character with chats and media via UI with single pre-check + delete-batch and restores via Undo toast', async ({ page }) => {
        const charName = 'Lyra';
        await awaitMainUI(page, server.baseURL);
        await selectCharacterForEditingViaUI(page, charName);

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

            const observedPostPaths = postRecorder.paths();
            expect(observedPostPaths).toContain('/api/media/deletion-candidates');
            expect(observedPostPaths).toContain('/api/characters/delete-batch');
            expect(observedPostPaths).not.toContain('/api/characters/snapshot');
            expect(observedPostPaths).not.toContain('/api/characters/all');

            await expect(page.locator('#rm_print_characters_block .character_select', { hasText: charName })).toHaveCount(0);
            expect(existsSync(lyraPaths.avatarPath)).toBe(false);
            expect(existsSync(lyraPaths.chatPath)).toBe(false);
            expect(existsSync(lyraPaths.galleryPath)).toBe(false);
            expect(existsSync(lyraPaths.spritePath)).toBe(false);

            const trashManifestPath = resolve(server.dataRoot, '_trash', 'default-user', undoToken, 'manifest.json');
            expect(existsSync(trashManifestPath)).toBe(true);

            const restoreResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/trash/restore' && res.request().method() === 'POST',
            );
            await undoButton.click();
            const restoreRes = await restoreResponsePromise;
            expect(restoreRes.ok()).toBe(true);

            await expect(page.locator('#rm_print_characters_block .character_select', { hasText: charName })).toHaveCount(1, { timeout: 10_000 });
            await expect.poll(() => existsSync(lyraPaths.avatarPath)).toBe(true);
            await expect.poll(() => existsSync(lyraPaths.chatPath)).toBe(true);
            await expect.poll(() => existsSync(lyraPaths.galleryPath)).toBe(true);
            await expect.poll(() => existsSync(lyraPaths.spritePath)).toBe(true);
            await expect.poll(() => existsSync(trashManifestPath)).toBe(false);
        } finally {
            postRecorder.detach();
        }
    });

    test('attaches X-Idempotency-Key on UI delete-batch request and purges _trash after Undo toast commit', async ({ page }) => {
        const charName = 'Cora';
        await awaitMainUI(page, server.baseURL);
        await selectCharacterForEditingViaUI(page, charName);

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
            await expect(page.locator('.toast-error')).toHaveCount(0);

            const commitRes = await commitResponsePromise;
            expect(commitRes.ok()).toBe(true);

            await expect.poll(() => existsSync(trashEntryDir), { timeout: 10_000 }).toBe(false);
            expect(existsSync(coraPaths.avatarPath)).toBe(false);
            expect(existsSync(coraPaths.chatPath)).toBe(false);
            expect(existsSync(coraPaths.galleryPath)).toBe(false);
        } finally {
            postRecorder.detach();
        }
    });

    test('renames character with sprites and group membership via UI with single rename-atomic request and no manual warning popup', async ({ page }) => {
        const oldAvatar = 'Vesper.png';
        const newAvatar = 'Vespera.png';
        const oldName = 'Vesper';
        const newName = 'Vespera';

        await awaitMainUI(page, server.baseURL);
        await selectCharacterForEditingViaUI(page, oldName);

        const postRecorder = attachPostRecorder(page);

        try {
            await expect(page.locator('#char-management-dropdown')).toBeVisible();
            const renameIdx = await page.locator('#char-management-dropdown option').evaluateAll(
                (options) => options.findIndex((o) => o.id === 'renameCharButton'),
            );
            expect(renameIdx).toBeGreaterThanOrEqual(0);
            await page.locator('#char-management-dropdown').selectOption({ index: renameIdx });

            const nameDialog = page.locator('dialog.popup[open]').last();
            await expect(nameDialog.locator('.popup-input')).toBeVisible({ timeout: 5_000 });
            await expect(nameDialog).toHaveAttribute('data-id', /.+/);
            const nameDialogId = await nameDialog.getAttribute('data-id');
            await nameDialog.locator('.popup-input').fill(newName);
            await nameDialog.locator('.popup-button-ok').click();
            await page.locator(`dialog.popup[data-id="${nameDialogId}"]`).waitFor({ state: 'detached', timeout: 5_000 });

            const pastChatsConfirm = page.locator('dialog.popup[open]', { hasText: /Past chats/i }).last();
            await expect(pastChatsConfirm).toBeVisible({ timeout: 5_000 });

            const renameResponsePromise = page.waitForResponse(
                (res) => new URL(res.url()).pathname === '/api/characters/rename-atomic' && res.request().method() === 'POST',
            );
            await pastChatsConfirm.locator('.popup-button-ok').click();
            const renameRes = await renameResponsePromise;
            expect(renameRes.ok()).toBe(true);

            await expect(page.locator('.toast-success', { hasText: 'Character renamed' })).toBeVisible({ timeout: 10_000 });
            await expect(page.locator('dialog.popup[open]')).toHaveCount(0);
            await expect(page.locator('.toast-error')).toHaveCount(0);

            const observedRenamePosts = postRecorder.paths();
            expect(observedRenamePosts.filter((p) => p === '/api/characters/rename-atomic')).toHaveLength(1);
            expect(observedRenamePosts).not.toContain('/api/characters/rename');
            expect(observedRenamePosts).not.toContain('/api/chats/rename-character');
            expect(observedRenamePosts).not.toContain('/api/groups/edit');

            await expect.poll(() => existsSync(resolve(server.dataRoot, 'default-user', 'characters', oldAvatar))).toBe(false);
            await expect.poll(() => existsSync(resolve(server.dataRoot, 'default-user', 'characters', newAvatar))).toBe(true);
            await expect.poll(() => existsSync(vesperPaths.oldSpritePath)).toBe(false);
            await expect.poll(() => existsSync(vesperPaths.newSpritePath)).toBe(true);

            const updatedGroup = JSON.parse(readFileSync(vesperPaths.groupFilePath, 'utf8'));
            expect(updatedGroup.members).toContain(newAvatar);
            expect(updatedGroup.members).not.toContain(oldAvatar);

            const updatedGroupLines = readFileSync(vesperPaths.groupChatPath, 'utf8')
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
