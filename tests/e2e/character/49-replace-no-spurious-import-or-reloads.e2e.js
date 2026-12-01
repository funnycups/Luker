// #49 — Replacing / updating a character card must not re-run fresh-card import
// prompts (legacy embedded world book, already-allowed scoped regex), must not
// reload the chat repeatedly, and must rewrite past chats server-side.

import { test, expect } from '../../harness/playwright.js';
import { resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { startServer } from '../../harness/server.js';
import { markOnboarded, writeWorldBook, BRYN_ENTRIES } from '../_lib/fixtures.js';
import { disableTagImportPopup, clickCharacterCard, openCharacterEditPanel, writeEmbeddedCharacter } from './_helpers.js';
import { awaitMainUI } from '../_lib/page.js';
import { write as writePngCard } from '../../../src/character-card-parser.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const V1_NAME = 'Ash v1';
const V1_AVATAR = 'ash-v1.png';
const V2_NAME = 'Ash v2';
const OLD_BOOK = 'ash-v1-headland';
const NEW_BOOK = 'ash-v2-tides';

const SCOPED_REGEX = [{
    id: 'ash-tide-format',
    scriptName: 'Tide Marker Format',
    findRegex: '/\\[TIDE\\]/g',
    replaceString: '[Tide]',
    trimStrings: [],
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
}];

const EMBEDDED_BOOK_V2 = {
    name: NEW_BOOK,
    entries: [
        {
            keys: ['beacon'],
            content: 'The headland beacon burns oil through every winter squall.',
            extensions: {},
            enabled: true,
            insertion_order: 0,
        },
    ],
    extensions: {},
};

function buildCardPng(seedPng, { name, description, characterBook = EMBEDDED_BOOK_V2, regexScripts = SCOPED_REGEX } = {}) {
    const data = {
        name,
        description,
        personality: 'Steady and observant.',
        scenario: 'Night watch at the reef tower.',
        first_mes: `*${name} checks the brass barometer.* "The glass is falling."`,
        mes_example: '',
        creator_notes: 'e2e fixture — replace lifecycle',
        system_prompt: `You are ${name}. Stay in scene.`,
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['rp', 'fixture'],
        creator: 'luker-e2e',
        character_version: name === V2_NAME ? '2.0' : '1.0',
        extensions: {
            regex_scripts: regexScripts,
        },
        character_book: characterBook,
    };
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        ...data,
        data,
    };
    return writePngCard(seedPng, JSON.stringify(payload));
}

function writeChatJsonl(chatsDir, charDirName, chatBase, messages) {
    const dir = resolve(chatsDir, charDirName);
    mkdirSync(dir, { recursive: true });
    const header = {
        user_name: 'User',
        character_name: V1_NAME,
        create_date: '2026-06-22@12h00m00s',
        chat_metadata: { integrity: `integrity-${chatBase}` },
    };
    const lines = [JSON.stringify(header), ...messages.map(m => JSON.stringify(m))];
    writeFileSync(resolve(dir, `${chatBase}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

async function installReplaceObservers(page) {
    await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        const records = {
            openedPopups: [],
            chatChangedCount: 0,
            characterImportedCount: 0,
            characterReplacedCount: 0,
        };
        const seenDialogs = new WeakSet();
        const recordDialog = (node) => {
            if (!(node instanceof HTMLElement)) return;
            const dialogs = node.matches('dialog.popup')
                ? [node]
                : Array.from(node.querySelectorAll('dialog.popup'));
            for (const dlg of dialogs) {
                if (dlg.hasAttribute('open') && !seenDialogs.has(dlg)) {
                    seenDialogs.add(dlg);
                    records.openedPopups.push(String(dlg.textContent || '').replace(/\s+/g, ' ').trim());
                }
            }
        };
        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === 'attributes' && mutation.target instanceof HTMLElement) {
                    recordDialog(mutation.target);
                }
                for (const added of mutation.addedNodes) {
                    recordDialog(added);
                }
            }
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['open'],
        });

        const onChatChanged = () => { records.chatChangedCount += 1; };
        const onImported = () => { records.characterImportedCount += 1; };
        const onReplaced = () => { records.characterReplacedCount += 1; };
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChanged);
        ctx.eventSource.on(ctx.eventTypes.CHARACTER_IMPORTED, onImported);
        ctx.eventSource.on(ctx.eventTypes.CHARACTER_REPLACED, onReplaced);

        window.__replaceAudit = {
            records,
            stop() {
                observer.disconnect();
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, onChatChanged);
                ctx.eventSource.removeListener(ctx.eventTypes.CHARACTER_IMPORTED, onImported);
                ctx.eventSource.removeListener(ctx.eventTypes.CHARACTER_REPLACED, onReplaced);
            },
        };
    });
}

let tmpDir, v2PngPath, sameNamePngPath;

test.describe('#49 — replace avoids spurious fresh-import prompts and redundant reloads', () => {
    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        tmpDir = (await scope.directory('luker-e2e-49')).path;
        const seed = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
        v2PngPath = resolve(tmpDir, 'ash-v2.png');
        writeFileSync(v2PngPath, buildCardPng(seed, {
            name: V2_NAME,
            description: 'Updated version 2 of Ash with expanded coastal charts.',
        }));
        sameNamePngPath = resolve(tmpDir, 'ash-v1-updated.png');
        writeFileSync(sameNamePngPath, buildCardPng(seed, {
            name: V1_NAME,
            description: 'Updated same-name card of Ash.',
            regexScripts: [],
        }));
    });

    test('renamed replacement keeps regex trust, suppresses legacy world-book alert, rewrites chats server-side, and reloads chat once', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const server = await startServer({
            scope: resources,
            batchKey: 'character',
            scenarioId: 'replace-clean-renamed',
            extraConfig: { performance: { lazyLoadCharacters: true } },
        });
        try {
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            const oldBook = writeWorldBook({ dataRoot: server.dataRoot, name: OLD_BOOK, entries: BRYN_ENTRIES });

            const activeChatOld = `${V1_NAME} - 2026-06-22@12h00m00s`;
            const secondChatOld = `${V1_NAME} - 2026-06-23@09h15m00s`;
            const customChat = 'Reef Survey Notes';

            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: V1_AVATAR,
                overrides: {
                    name: V1_NAME,
                    chat: activeChatOld,
                    extensions: {
                        world: oldBook,
                        regex_scripts: SCOPED_REGEX,
                    },
                },
            });

            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats');
            writeChatJsonl(chatsDir, 'ash-v1', activeChatOld, [
                { name: V1_NAME, is_user: false, is_system: false, mes: 'Active tide ledger [TIDE].' },
                { name: 'User', is_user: true, is_system: false, mes: 'Logging the wind.' },
            ]);
            writeChatJsonl(chatsDir, 'ash-v1', secondChatOld, [
                { name: V1_NAME, is_user: false, is_system: false, mes: 'Second patrol entry.' },
            ]);
            writeChatJsonl(chatsDir, 'ash-v1', customChat, [
                { name: V1_NAME, is_user: false, is_system: false, mes: 'Custom named patrol.' },
            ]);

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, V1_NAME);

            // First open surfaces the real scoped-regex permission dialog for Ash v1.
            // Approve it through the real UI so character_allowed_regex + AlertRegex are established.
            const regexPopup = page.locator('dialog.popup[open]', {
                hasText: /embedded regex script|内置正则脚本|內嵌正則腳本/i,
            }).last();
            await expect(regexPopup).toBeVisible({ timeout: 15_000 });
            await regexPopup.locator('.popup-button-ok').click();
            await expect(regexPopup).toHaveCount(0);

            await openCharacterEditPanel(page);
            await expect(page.locator('#character_world')).toHaveValue(oldBook);

            // Start read-only request & DOM/event instrumentation only AFTER the
            // initial selection settles, and AFTER clicking "Replace with File"
            // so the replace-confirmation dialog itself isn't counted.
            const requests = { chatsGet: 0, chatsPatch: 0, chatsRenameCharacter: 0 };
            let trackingRequests = false;
            page.on('request', (req) => {
                if (!trackingRequests) return;
                const url = req.url();
                if (url.endsWith('/api/chats/get')) requests.chatsGet += 1;
                if (url.endsWith('/api/chats/patch')) requests.chatsPatch += 1;
                if (url.endsWith('/api/chats/rename-character')) requests.chatsRenameCharacter += 1;
            });

            // Trigger Replace / Update -> Replace with File, then begin observing right
            // before handing the replacement PNG to the file input.
            await page.evaluate(() => {
                const sel = document.querySelector('#char-management-dropdown');
                const opt = sel.querySelector('#replace_update');
                opt.selected = true;
                window.jQuery(sel).trigger('change');
            });
            const confirmPopup = page.locator('dialog.popup[open]').last();
            await confirmPopup.waitFor({ state: 'visible', timeout: 5_000 });
            await confirmPopup.locator('.popup-button-custom', { hasText: /Replace with File/i }).first().click();
            await confirmPopup.waitFor({ state: 'detached', timeout: 5_000 });

            await installReplaceObservers(page);
            trackingRequests = true;

            await page.locator('#character_replace_file').setInputFiles(v2PngPath);

            const worldPopup = page.locator('dialog.popup[open]', {
                hasText: /Replace: what should happen to the world book\?|替换角色卡：要如何处理世界书？|替換角色卡：要如何處理世界書？/,
            }).last();
            await expect(worldPopup).toBeVisible({ timeout: 25_000 });

            await worldPopup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            }).click();
            await expect(page.locator('dialog.popup[open]')).toHaveCount(0, { timeout: 10_000 });

            await expect.poll(() => page.evaluate(() => window.__replaceAudit.records.characterReplacedCount), { timeout: 10_000 })
                .toBe(1);

            const audit = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const out = {
                    ...window.__replaceAudit.records,
                    allowedRegex: [...(ctx.extensionSettings?.character_allowed_regex || [])],
                    alertRegexOld: ctx.accountStorage?.getItem?.('AlertRegex_ash-v1.png'),
                    alertRegexNew: ctx.accountStorage?.getItem?.('AlertRegex_Ash v2.png'),
                    alertWiNew: ctx.accountStorage?.getItem?.('AlertWI_Ash v2.png'),
                    activeChatId: ctx.getCurrentChatId?.(),
                    boundWorld: ctx.characters?.[ctx.characterId]?.data?.extensions?.world || '',
                };
                window.__replaceAudit.stop();
                return out;
            });
            trackingRequests = false;

            // Only the core post-replace world-book decision popup should ever have opened.
            expect(audit.openedPopups).toHaveLength(1);
            expect(audit.openedPopups[0]).toMatch(/Replace: what should happen to the world book\?|替换角色卡：要如何处理世界书？|替換角色卡：要如何處理世界書？/);
            expect(audit.openedPopups.some(text => /This character has an embedded World\/Lorebook/i.test(text))).toBe(false);
            expect(audit.openedPopups.some(text => /embedded regex script|内置正则脚本|內嵌正則腳本/i.test(text))).toBe(false);

            // Single chat reload, server-side past-chat rewrite, no fresh-import event.
            expect(audit.chatChangedCount).toBe(1);
            expect(audit.characterImportedCount).toBe(0);
            expect(requests.chatsGet).toBe(1);
            expect(requests.chatsPatch).toBe(0);
            expect(requests.chatsRenameCharacter).toBe(1);

            // Regex trust & alert flags migrated to the new avatar.
            expect(audit.allowedRegex).toContain(`${V2_NAME}.png`);
            expect(audit.allowedRegex).not.toContain(V1_AVATAR);
            expect(audit.alertRegexOld).toBeNull();
            expect(audit.alertRegexNew).toBe('true');
            expect(audit.alertWiNew).toBe('true');
            expect(audit.boundWorld).toBe(oldBook);

            // Past chats rewritten and auto-generated files renamed on disk.
            const expectedActiveNew = `${V2_NAME} - 2026-06-22@12h00m00s`;
            const expectedSecondNew = `${V2_NAME} - 2026-06-23@09h15m00s`;
            expect(audit.activeChatId).toBe(expectedActiveNew);

            const v2ChatsDir = resolve(chatsDir, V2_NAME);
            expect(existsSync(v2ChatsDir)).toBe(true);
            expect(readdirSync(v2ChatsDir).filter(name => name.endsWith('.jsonl')).sort()).toEqual([
                `${expectedActiveNew}.jsonl`,
                `${expectedSecondNew}.jsonl`,
                `${customChat}.jsonl`,
            ].sort());

            for (const file of [expectedActiveNew, expectedSecondNew, customChat]) {
                const lines = readFileSync(resolve(v2ChatsDir, `${file}.jsonl`), 'utf8').split('\n').filter(Boolean);
                const msgs = lines.slice(1).map(line => JSON.parse(line));
                const charMsg = msgs.find(m => !m.is_user && !m.is_system);
                expect(charMsg.name, `chat ${file} carries updated character name`).toBe(V2_NAME);
            }
        } finally {
            await server.stop();
        }
    });

    test('same-name replacement suppresses legacy embedded world-book alert even when AlertWI was never previously set', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const server = await startServer({
            scope: resources,
            batchKey: 'character',
            scenarioId: 'replace-clean-same-name',
            extraConfig: { performance: { lazyLoadCharacters: true } },
        });
        try {
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            const oldBook = writeWorldBook({ dataRoot: server.dataRoot, name: OLD_BOOK, entries: BRYN_ENTRIES });

            // Original card is bound to an existing world book and has NO embedded character_book,
            // so AlertWI_ash-v1.png is never stamped when opening the character.
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: V1_AVATAR,
                overrides: {
                    name: V1_NAME,
                    extensions: { world: oldBook },
                },
            });

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, V1_NAME);
            await openCharacterEditPanel(page);

            const alertBefore = await page.evaluate(() => window.Luker.getContext().accountStorage?.getItem?.('AlertWI_ash-v1.png'));
            expect(alertBefore).toBeNull();

            await page.evaluate(() => {
                const sel = document.querySelector('#char-management-dropdown');
                const opt = sel.querySelector('#replace_update');
                opt.selected = true;
                window.jQuery(sel).trigger('change');
            });
            const confirmPopup = page.locator('dialog.popup[open]').last();
            await confirmPopup.waitFor({ state: 'visible', timeout: 5_000 });
            await confirmPopup.locator('.popup-button-custom', { hasText: /Replace with File/i }).first().click();
            await confirmPopup.waitFor({ state: 'detached', timeout: 5_000 });

            await installReplaceObservers(page);
            await page.locator('#character_replace_file').setInputFiles(sameNamePngPath);

            const worldPopup = page.locator('dialog.popup[open]', {
                hasText: /Replace: what should happen to the world book\?|替换角色卡：要如何处理世界书？|替換角色卡：要如何處理世界書？/,
            }).last();
            await expect(worldPopup).toBeVisible({ timeout: 25_000 });

            await worldPopup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            }).click();
            await expect(page.locator('dialog.popup[open]')).toHaveCount(0, { timeout: 10_000 });

            await expect.poll(() => page.evaluate(() => window.__replaceAudit.records.characterReplacedCount), { timeout: 10_000 })
                .toBe(1);

            const audit = await page.evaluate(() => {
                const out = { ...window.__replaceAudit.records };
                window.__replaceAudit.stop();
                return out;
            });

            expect(audit.openedPopups).toHaveLength(1);
            expect(audit.openedPopups.some(text => /This character has an embedded World\/Lorebook/i.test(text))).toBe(false);
            expect(audit.chatChangedCount).toBe(1);
            expect(audit.characterImportedCount).toBe(0);
        } finally {
            await server.stop();
        }
    });
});
