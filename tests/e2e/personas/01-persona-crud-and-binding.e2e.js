// Consolidated E2E suite for persona CRUD, switching, character binding, and
// custom avatar upload persistence.

import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeRightNavDrawer,
    reloadAndAwait,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';
import { openPersonaPanel, selectPersonaByName } from '../_lib/ui-persona-preset.js';
import { preseedPersona, writeCharacterWithChunks } from './_helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SAMPLE_PNG = resolve(__dirname, '..', '..', '..', 'public', 'img', 'addbg3.png');

async function openPersonaPanelViaJsClick(page) {
    await page.waitForFunction(() => !!document.querySelector('#persona-management-button .drawer-toggle'), { timeout: 5000 });
    const isOpen = await page.evaluate(() => {
        const icon = document.querySelector('#persona-management-button .drawer-icon');
        const content = document.querySelector('#PersonaManagement');
        return Boolean(icon?.classList.contains('openIcon') && content?.classList.contains('openDrawer'));
    });
    if (!isOpen) {
        await page.evaluate(() => {
            const toggle = document.querySelector('#persona-management-button .drawer-toggle');
            toggle?.click();
        });
    }
    await expect(page.locator('#PersonaManagement')).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
    await expect(page.locator('#persona-management-button .drawer-icon')).toHaveClass(/\bopenIcon\b/, { timeout: 5000 });
    await page.locator('#persona-management-block').waitFor({ state: 'visible', timeout: 5000 });
}

async function selectCharacterCard(page, name) {
    const bindingPopup = page.locator('.popup .persona-binding-popup-button', { hasText: /Keep Global|Character Only|Cancel/i }).first();
    if (await bindingPopup.isVisible()) {
        const keep = page.locator('.popup .persona-binding-popup-button', { hasText: /Keep Global/i }).first();
        if (await keep.isVisible()) {
            await keep.click();
        } else {
            await page.locator('.popup .persona-binding-popup-button', { hasText: /Cancel/i }).first().click();
        }
        await bindingPopup.waitFor({ state: 'detached', timeout: 5000 });
    }

    const personaOpen = await page.evaluate(() => {
        const icon = document.querySelector('#persona-management-button .drawer-icon');
        return icon && icon.classList.contains('openIcon');
    });
    if (personaOpen) {
        await page.evaluate(() => {
            const toggle = document.querySelector('#persona-management-button .drawer-toggle');
            toggle?.click();
        });
        await page.waitForFunction(() => {
            const icon = document.querySelector('#persona-management-button .drawer-icon');
            return icon && icon.classList.contains('closedIcon');
        }, { timeout: 3000 }).catch(() => {});
    }

    const onboardingHeader = page.locator('.popup', { hasText: /Welcome to Luker|歡迎使用|欢迎使用/ }).first();
    if (await onboardingHeader.isVisible().catch(() => false)) {
        await page.locator('.popup .popup-button-cancel, .popup .popup-button-ok').first().click().catch(() => {});
    }

    const drawerClosed = await page.locator('#rightNavDrawerIcon.closedIcon').count() > 0;
    if (drawerClosed) {
        await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            const toggle = i?.closest('.drawer-toggle') || i;
            toggle?.click();
        });
        await page.waitForFunction(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            return i && i.classList.contains('openIcon');
        }, { timeout: 3000 }).catch(() => {});
    }

    const editorVisible = await page.evaluate(() => {
        const root = document.querySelector('#right-nav-panel');
        return root?.dataset?.menuType && root.dataset.menuType !== 'characters';
    });
    if (editorVisible) {
        await page.evaluate(() => {
            const btn = document.querySelector('#rm_button_characters');
            btn?.click();
        });
        await page.waitForFunction(() => {
            const root = document.querySelector('#right-nav-panel');
            return root?.dataset?.menuType === 'characters';
        }, { timeout: 5000 }).catch(() => {});
    }

    const charBlock = page.locator('#rm_print_characters_block');
    await charBlock.waitFor({ state: 'visible', timeout: 10_000 });

    const card = charBlock.locator('.character_select', { hasText: name }).first();
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.click();

    await page.waitForFunction((wantName) => {
        const ctx = window.Luker.getContext();
        const cid = Number(ctx.characterId);
        return Number.isFinite(cid) && ctx.characters[cid]?.name === wantName;
    }, name, { timeout: 10_000 });
    await expect(page.locator('#character_name_pole')).toHaveValue(name, { timeout: 10_000 });
}

async function bindPersonaToCurrentCharacter(page, personaName) {
    await openPersonaPanelViaJsClick(page);
    await selectPersonaByName(page, personaName);
    const savedMeta = page.waitForResponse(
        r => (r.url().includes('/api/chats/') || r.url().includes('/api/settings/')) && r.request().method() === 'POST',
        { timeout: 10_000 },
    );
    await page.locator('#lock_persona_to_char').click();
    const keepGlobalBtn = page.locator('.popup .persona-binding-popup-button', { hasText: /Keep Global/i }).first();
    await keepGlobalBtn.waitFor({ state: 'visible', timeout: 5000 });
    await keepGlobalBtn.click();
    await keepGlobalBtn.waitFor({ state: 'detached', timeout: 8_000 });
    await savedMeta;
}

test.describe('#99 — persona switch propagates to user name and prompt', () => {
    test('switch to "Iyana" via real card click; send turn; bubble + outbound prompt carry Iyana', async ({ page, resources }) => {
        const PERSONA_AVATAR_ID = 'iyana-e2e.png';
        const PERSONA_NAME = 'Iyana';
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Ash leans on the rail, gaze sweeping the dark reef.* "The wind has not been honest tonight. Tell me what you saw before the moon turned."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'personas', scenarioId: 'create-switch' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeCharacterWithChunks({ dataRoot: server.dataRoot });
            preseedPersona({
                dataRoot: server.dataRoot,
                avatarId: PERSONA_AVATAR_ID,
                name: PERSONA_NAME,
                description: 'Iyana of the wind-cut cliffs, slow to trust the tide.',
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Ash the Cartographer');

            await page.waitForFunction(() => (window.Luker?.getContext?.()?.chat?.length ?? 0) >= 1,
                { timeout: 10_000 }).catch(() => {});

            await openPersonaPanel(page);
            const cardCount = await page.locator(`#user_avatar_block .avatar-container[data-avatar-id="${PERSONA_AVATAR_ID}"]`).count();
            expect(cardCount, 'pre-seeded persona avatar card should be present in the panel').toBeGreaterThan(0);

            await selectPersonaByName(page, PERSONA_NAME);

            await page.waitForFunction((expected) => window.Luker.getContext().name1 === expected,
                PERSONA_NAME, { timeout: 10_000 });
            expect(await page.evaluate(() => window.Luker.getContext().name1)).toBe(PERSONA_NAME);

            await closeRightNavDrawer(page).catch(() => {});

            const before = mock.requests.length;
            await sendMessageAndAwaitReply(page, 'I read the swell against the breaker rocks and waited.');
            const chatReq = mock.requests.slice(before).find(r => r.url.includes('chat/completions'));
            expect(chatReq, 'mock did not receive a chat request after send').toBeTruthy();

            const lastUserBubble = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const last = [...ctx.chat].reverse().find(m => m.is_user);
                return last ? { name: last.name, mes: last.mes } : null;
            });
            expect(lastUserBubble?.name).toBe(PERSONA_NAME);
            expect(lastUserBubble?.mes).toMatch(/breaker rocks/);

            const flat = JSON.stringify(chatReq.body.messages);
            expect(flat).toMatch(/breaker rocks/);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#100 — persona auto-switches with character + bindings persist', () => {
    test('bind A->Char1, B->Char2 via real UI; switching character flips persona; survives restart', async ({ page, resources }) => {
        test.setTimeout(300_000);
        const PERSONA_A_ID = 'persona-a-e2e.png';
        const PERSONA_B_ID = 'persona-b-e2e.png';
        const mock = await startMockLLM({
            scriptedReplies: [
                '*Ash narrows her eyes at the dark line of breakers.* "The tide is still settling. Stay close."',
                '*Bryn keeps the lantern trim, her hands steady on the brass.* "Speak quietly. The cliff carries voices."',
            ],
        });
        try {
            const server = await startServer({ scope: resources, batchKey: 'personas', scenarioId: 'bind-char' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeCharacterWithChunks({ dataRoot: server.dataRoot, avatarFile: 'char-ash.png', overrides: { name: 'Char1Ash' } });
            writeCharacterWithChunks({ dataRoot: server.dataRoot, avatarFile: 'char-bryn.png', overrides: { name: 'Char2Bryn' } });
            preseedPersona({ dataRoot: server.dataRoot, avatarId: PERSONA_A_ID, name: 'PersonaA', description: 'A quiet north-coast surveyor.' });
            preseedPersona({ dataRoot: server.dataRoot, avatarId: PERSONA_B_ID, name: 'PersonaB', description: 'A southern-reef pilot, slow and patient.' });

            await awaitMainUI(page, server.baseURL);

            await selectCharacterCard(page, 'Char1Ash');
            await bindPersonaToCurrentCharacter(page, 'PersonaA');

            await selectCharacterCard(page, 'Char2Bryn');
            await bindPersonaToCurrentCharacter(page, 'PersonaB');

            await selectCharacterCard(page, 'Char1Ash');
            await page.waitForFunction(() => window.Luker.getContext().name1 === 'PersonaA', { timeout: 10_000 });
            expect(await page.evaluate(() => window.Luker.getContext().name1)).toBe('PersonaA');

            await selectCharacterCard(page, 'Char2Bryn');
            await page.waitForFunction(() => window.Luker.getContext().name1 === 'PersonaB', { timeout: 10_000 });
            expect(await page.evaluate(() => window.Luker.getContext().name1)).toBe('PersonaB');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            await selectCharacterCard(page, 'Char1Ash');
            await page.waitForFunction(() => window.Luker.getContext().name1 === 'PersonaA', { timeout: 15_000 });
            expect(await page.evaluate(() => window.Luker.getContext().name1)).toBe('PersonaA');

            await selectCharacterCard(page, 'Char2Bryn');
            await page.waitForFunction(() => window.Luker.getContext().name1 === 'PersonaB', { timeout: 15_000 });
            expect(await page.evaluate(() => window.Luker.getContext().name1)).toBe('PersonaB');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#101 — persona avatar upload persists to disk and is served', () => {
    test('upload custom avatar; restart; file is still served + thumbnail responds', async ({ page, resources }) => {
        const mock = await startMockLLM({ scriptedReplies: [] });
        try {
            const server = await startServer({ scope: resources, batchKey: 'personas', scenarioId: 'avatar-upload' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);

            const pngStats = statSync(SAMPLE_PNG);
            expect(pngStats.size).toBeGreaterThan(0);

            const targetName = `e2e-101-avatar-${Date.now()}.png`;

            const uploadResult = await page.evaluate(async ({ overwriteName, pngBytesBase64 }) => {
                const bin = Uint8Array.from(atob(pngBytesBase64), c => c.charCodeAt(0));
                const blob = new Blob([bin], { type: 'image/png' });
                const fd = new FormData();
                fd.append('avatar', blob, 'source.png');
                fd.append('overwrite_name', overwriteName);

                const ctx = window.Luker.getContext();
                const headers = ctx.getRequestHeaders();
                delete headers['Content-Type'];
                delete headers['content-type'];

                const resp = await fetch('/api/avatars/upload', {
                    method: 'POST',
                    headers,
                    body: fd,
                });
                const text = await resp.text();
                return { status: resp.status, body: text };
            }, {
                overwriteName: targetName,
                pngBytesBase64: readFileSync(SAMPLE_PNG).toString('base64'),
            });

            expect(uploadResult.status, `upload should succeed; body: ${uploadResult.body}`).toBe(200);
            const uploaded = JSON.parse(uploadResult.body);
            expect(uploaded.path).toBe(targetName);

            const onDisk = resolve(server.dataRoot, 'default-user', 'User Avatars', targetName);
            expect(statSync(onDisk).size).toBeGreaterThan(0);

            const thumbResult = await page.evaluate(async ({ name }) => {
                const url = `/thumbnail?type=persona&file=${encodeURIComponent(name)}`;
                const resp = await fetch(url);
                return {
                    status: resp.status,
                    contentType: resp.headers.get('content-type') || '',
                    bytesLen: (await resp.arrayBuffer()).byteLength,
                };
            }, { name: targetName });
            expect(thumbResult.status).toBe(200);
            expect(thumbResult.contentType).toContain('image/');
            expect(thumbResult.bytesLen).toBeGreaterThan(0);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const afterRestartThumb = await page.evaluate(async ({ name }) => {
                const url = `/thumbnail?type=persona&file=${encodeURIComponent(name)}`;
                const resp = await fetch(url);
                return { status: resp.status, bytesLen: (await resp.arrayBuffer()).byteLength };
            }, { name: targetName });
            expect(afterRestartThumb.status).toBe(200);
            expect(afterRestartThumb.bytesLen).toBeGreaterThan(0);
        } finally {
            await mock.stop();
        }
    });
});
