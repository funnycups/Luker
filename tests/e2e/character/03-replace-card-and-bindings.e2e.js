// Consolidated E2E suite for character card replacement flows:
// three-choice post-replace popup (#25), full world-book merge/rollback/cancel
// sweep (#28), local binding preservation (#31), per-category conflict dialog
// (#32), and card identity + chat + CardApp rename (#35).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    appendConnectionProfile,
    bootstrapCustomBackend,
    BRYN_ENTRIES,
    markOnboarded,
    writeWorldBook,
} from '../_lib/fixtures.js';
import {
    awaitMainUI,
    getChatSnapshot,
    getRenderedChatTexts,
    reloadAndAwait,
    selectCharacterProgrammatic,
} from '../_lib/page.js';
import { openChangeHistory, undoLatestHistoryEntry } from '../_lib/ui-workbench.js';
import { read as readPngCard, write as writePngCard } from '../../../src/character-card-parser.js';
import {
    clickCharacterCard,
    disableTagImportPopup,
    dismissAnyPopup,
    openCharacterEditPanel,
    openReplaceWithFile as openReplaceWithFileHelper,
    writeEmbeddedCharacter,
} from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function readSeedPng() {
    return readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
}

async function waitForReplaceChoicePopup(page) {
    const popup = page.locator('dialog.popup[open]', {
        hasText: /Replace:|替换角色卡|替換角色卡/,
    }).last();
    await popup.waitFor({ state: 'visible', timeout: 20_000 });
    return popup;
}

function readReplacedCardByName(dataRoot, targetName) {
    const charsDir = resolve(dataRoot, 'default-user/characters');
    for (const file of readdirSync(charsDir).filter(name => name.endsWith('.png'))) {
        try {
            const meta = JSON.parse(readPngCard(readFileSync(resolve(charsDir, file))));
            if ((meta?.data?.name || meta?.name) === targetName) {
                return meta.data;
            }
        } catch { /* not a card */ }
    }
    throw new Error(`replacement card ${targetName} not found on disk`);
}

test.describe('#25 — post-replace popup three-choice flow', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const ASH_BOOK = 'bryn-headland-ash';

    const BRIALLEN_NAME = 'Briallen the Lighthouse Keeper';
    const BRIALLEN_BOOK_NAME = 'briallen-tides';
    const BRIALLEN_DESCRIPTION = 'A weathered keeper of the eastern light, raised on the rocks beyond the reef. She knows every tide and every name carved into the lantern base.';
    const BRIALLEN_FIRST_MES = '*Briallen does not turn from the lantern.* "Close the hatch. The wick is fickle and the night is long. Tell me what brought you up the stair."';
    const BRIALLEN_EMBEDDED_BOOK = {
        name: BRIALLEN_BOOK_NAME,
        entries: [
            {
                keys: ['eastern light', 'lantern'],
                content: 'The eastern light burns whale oil on a sixteen-hour cycle. The wick must be trimmed at slack tide or it smokes.',
                extensions: {},
                enabled: true,
                insertion_order: 0,
            },
            {
                keys: ['reef'],
                content: 'The reef shifts three feet a year. Old maps are obsolete by their fifth winter.',
                extensions: {},
                enabled: true,
                insertion_order: 1,
            },
        ],
        extensions: {},
    };

    function buildBriallenPng(seedPng, characterBook = BRIALLEN_EMBEDDED_BOOK) {
        const data = {
            name: BRIALLEN_NAME,
            description: BRIALLEN_DESCRIPTION,
            personality: 'Patient. Sees patterns. Suspicious of unfamiliar lights at sea but never of unfamiliar people on her dock.',
            scenario: 'You climb the spiral stair as Briallen trims the wick. Outside, the reef is restless and the wind smells of brine.',
            first_mes: BRIALLEN_FIRST_MES,
            mes_example: '',
            creator_notes: 'e2e fixture — replace-popup-three-choices',
            system_prompt: 'You are Briallen. Stay in scene. Reply with one to three paragraphs.',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                depth_prompt: { prompt: '', depth: 4, role: 'system' },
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

    async function openReplaceWithFile(page, pngPath) {
        const label = (await page.locator('#replace_update').textContent()).trim();
        await page.locator('#char-management-dropdown').selectOption({ label });
        const firstPopup = page.locator('dialog.popup[open]').last();
        await firstPopup.waitFor({ state: 'visible', timeout: 5000 });
        const fileBtn = firstPopup.locator('.popup-button-custom', { hasText: /Replace with File/i }).first();
        await fileBtn.click();
        await firstPopup.waitFor({ state: 'detached', timeout: 5000 });
        await page.locator('#character_replace_file').setInputFiles(pngPath);
    }

    test('IMPORT path: clicking "Import the new card\'s embedded world book" creates the new world file, binds it as primary, and the old book stays on disk untouched', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-popup-import')).path;
            const briallenPngPath = resolve(tmpDir, 'briallen.png');
            writeFileSync(briallenPngPath, buildBriallenPng(readSeedPng()));

            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'replace-popup-import' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const ashBook = writeWorldBook({ dataRoot: server.dataRoot, name: ASH_BOOK, entries: BRYN_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-import-branch.png',
                overrides: { extensions: { world: ashBook } },
            });

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            const beforeBinding = page.locator('#character_world');
            await expect(beforeBinding).toHaveValue(ashBook);

            await openReplaceWithFile(page, briallenPngPath);
            const popup = await waitForReplaceChoicePopup(page);

            const importBtn = popup.locator('.popup-button-custom', {
                hasText: /Import new book|导入新世界书|匯入新世界書/,
            }).first();
            const editorBtn = popup.locator('.popup-button-custom', {
                hasText: /Merge in AI Assistant|在 AI 助手中合并|在 AI 助手中合併/,
            }).first();
            const skipBtn = popup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            }).first();
            await expect(importBtn).toBeVisible();
            await expect(editorBtn).toBeVisible();
            await expect(skipBtn).toBeVisible();

            const savedBook = page.waitForResponse(response => response.url().endsWith('/api/worldinfo/edit') && response.request().postDataJSON().name === BRIALLEN_BOOK_NAME);
            await importBtn.click();
            expect((await savedBook).ok()).toBe(true);
            await expect(popup).toHaveCount(0);

            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${BRIALLEN_BOOK_NAME}.json`);
            await page.waitForFunction(async ({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return Array.isArray(names) && names.includes(name);
            }, { name: BRIALLEN_BOOK_NAME }, { timeout: 10_000 });
            expect(existsSync(newBookPath), `${newBookPath} should exist after import-branch`).toBe(true);
            const importedBook = JSON.parse(readFileSync(newBookPath, 'utf8'));
            const importedComments = Object.values(importedBook.entries).map(e => String(e.content || ''));
            expect(importedComments.some(c => c.includes('eastern light burns whale oil'))).toBe(true);

            await page.waitForFunction(({ name, want }) => {
                const ctx = window.Luker?.getContext?.();
                const idx = ctx?.characters?.findIndex?.(c => (c?.data?.name || c?.name) === name) ?? -1;
                const bound = idx >= 0 ? ctx.characters[idx]?.data?.extensions?.world : '';
                return String(bound || '').trim() === want;
            }, { name: BRIALLEN_NAME, want: BRIALLEN_BOOK_NAME }, { timeout: 10_000 });

            const ashBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${ashBook}.json`);
            const stillThere = JSON.parse(readFileSync(ashBookPath, 'utf8'));
            const stillComments = Object.values(stillThere.entries).map(e => String(e.comment || ''));
            expect(stillComments).toEqual(expect.arrayContaining(['reef-conditions', 'drifters']));

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await clickCharacterCard(page, BRIALLEN_NAME, { timeoutMs: 20_000 });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await page.waitForFunction(({ name, want }) => {
                const ctx = window.Luker?.getContext?.();
                const idx = ctx?.characters?.findIndex?.(c => (c?.data?.name || c?.name) === name) ?? -1;
                const bound = idx >= 0 ? ctx.characters[idx]?.data?.extensions?.world : '';
                return String(bound || '').trim() === want;
            }, { name: BRIALLEN_NAME, want: BRIALLEN_BOOK_NAME }, { timeout: 10_000 });
        } finally {
            await mock.stop();
        }
    });

    test('KEEP path: clicking "Keep old book" preserves the old binding and does NOT create the new card\'s embedded book', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-popup-keep')).path;
            const briallenPngPath = resolve(tmpDir, 'briallen.png');
            writeFileSync(briallenPngPath, buildBriallenPng(readSeedPng()));

            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'replace-popup-keep' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const ashBook = writeWorldBook({ dataRoot: server.dataRoot, name: ASH_BOOK, entries: BRYN_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-keep-branch.png',
                overrides: { extensions: { world: ashBook } },
            });

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await expect(page.locator('#character_world')).toHaveValue(ashBook);

            await openReplaceWithFile(page, briallenPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            const skipBtn = popup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            }).first();
            await expect(skipBtn).toBeVisible();
            await skipBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            await page.waitForFunction(({ name, want }) => {
                const ctx = window.Luker?.getContext?.();
                const idx = ctx?.characters?.findIndex?.(c => (c?.data?.name || c?.name) === name) ?? -1;
                const bound = idx >= 0 ? ctx.characters[idx]?.data?.extensions?.world : '';
                return String(bound || '').trim() === want;
            }, { name: BRIALLEN_NAME, want: ashBook }, { timeout: 10_000 });

            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${BRIALLEN_BOOK_NAME}.json`);
            expect(existsSync(newBookPath), `${newBookPath} must NOT exist when user chose skip-and-keep`).toBe(false);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await clickCharacterCard(page, BRIALLEN_NAME, { timeoutMs: 20_000 });
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await page.waitForFunction(({ name, want }) => {
                const ctx = window.Luker?.getContext?.();
                const idx = ctx?.characters?.findIndex?.(c => (c?.data?.name || c?.name) === name) ?? -1;
                const bound = idx >= 0 ? ctx.characters[idx]?.data?.extensions?.world : '';
                return String(bound || '').trim() === want;
            }, { name: BRIALLEN_NAME, want: ashBook }, { timeout: 10_000 });
            expect(existsSync(newBookPath), 'still no embedded book file after restart').toBe(false);
        } finally {
            await mock.stop();
        }
    });

    test('MERGE path: materializes new book, stages previous/incoming snapshots to /scratch/post-replace/, opens unified AI Assistant, and Change history Undo restores previous binding', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'replace-popup-merge' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            const ashBook = writeWorldBook({ dataRoot: server.dataRoot, name: ASH_BOOK, entries: BRYN_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-editor-branch.png',
                overrides: { extensions: { world: ashBook } },
            });
            const importedBook = structuredClone(BRIALLEN_EMBEDDED_BOOK);
            const completeEntry = `${'The keeper records the entire night watch. '.repeat(30)}Final ledger entry.`;
            importedBook.entries[0].content = completeEntry;
            const importDirectory = await resources.directory('complete replacement preview');
            const completeCardPath = resolve(importDirectory.path, 'complete-card.png');
            writeFileSync(completeCardPath, buildBriallenPng(readSeedPng(), importedBook));

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${BRIALLEN_BOOK_NAME}.json`);
            expect(existsSync(newBookPath), `${BRIALLEN_BOOK_NAME}.json must NOT exist before replace`).toBe(false);

            const reqBefore = mock.requests.length;
            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [
                            { name: 'wb_read', arguments: { path: '/scratch/post-replace/previous-book.json', offset: 1, limit: 200 } },
                            { name: 'wb_read', arguments: { path: '/scratch/post-replace/incoming-book.json', offset: 1, limit: 200 } },
                            { name: 'wb_read', arguments: { path: '/scratch/post-replace/card-diff.json', offset: 1, limit: 200 } },
                        ],
                    };
                }
                return { text: 'Diffed previous and incoming world books from /scratch/post-replace/.' };
            });

            await openReplaceWithFile(page, completeCardPath);
            const popup = await waitForReplaceChoicePopup(page);
            const mergeBtn = popup.locator('.popup-button-custom', {
                hasText: /Merge in AI Assistant|在 AI 助手中合并|在 AI 助手中合併/,
            }).first();
            await mergeBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            const win = page.locator('.wbench .wb-win').first();
            await expect(win).toBeVisible({ timeout: 30_000 });
            await expect(win.locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/, { timeout: 10_000 });

            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return Array.isArray(names) && names.includes(name);
            }, { name: BRIALLEN_BOOK_NAME }, { timeout: 10_000 });
            expect(existsSync(newBookPath)).toBe(true);

            await expect(win.locator('.wb-msg-ai').last()).toContainText('Diffed previous and incoming world books', { timeout: 30_000 });
            mock.clearScriptedCompletion();

            const chatReqs = mock.requests.slice(reqBefore).filter(r => String(r.url || '').includes('/chat/completions'));
            expect(chatReqs.length).toBeGreaterThanOrEqual(2);
            const round2Payload = JSON.stringify(chatReqs[1].body?.messages || []);
            expect(round2Payload).toContain(ashBook);
            expect(round2Payload).toContain(BRIALLEN_BOOK_NAME);
            expect(round2Payload).toContain(completeEntry);
            expect(round2Payload).toContain('description');

            await openChangeHistory(page);
            await undoLatestHistoryEntry(page);
            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return !(Array.isArray(names) && names.includes(name));
            }, { name: BRIALLEN_BOOK_NAME }, { timeout: 10_000 });
            expect(existsSync(newBookPath), 'new book file must be deleted after history undo').toBe(false);

            await win.locator('.wb-titlebar .is-close').first().click();
            await expect(win).toBeHidden({ timeout: 10_000 });
            expect((await page.locator('#character_world').inputValue()) || '').toBe(ashBook);
        } finally {
            await mock.stop();
        }
    });

    test('NO PREVIOUS BOOK: when the replaced card had no bound world book, the "Skip and keep" button is hidden', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-popup-nobound')).path;
            const briallenPngPath = resolve(tmpDir, 'briallen.png');
            writeFileSync(briallenPngPath, buildBriallenPng(readSeedPng()));

            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'replace-popup-nobound' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-nobound-branch.png',
                overrides: { extensions: {} },
            });

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            expect((await page.locator('#character_world').inputValue()) || '').toBe('');

            await openReplaceWithFile(page, briallenPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            const importBtn = popup.locator('.popup-button-custom', {
                hasText: /Import new book|导入新世界书|匯入新世界書/,
            }).first();
            const mergeBtn = popup.locator('.popup-button-custom', {
                hasText: /Merge in AI Assistant|在 AI 助手中合并|在 AI 助手中合併/,
            }).first();
            const skipBtn = popup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            });
            await expect(importBtn).toBeVisible();
            await expect(mergeBtn).toBeVisible();
            await expect(skipBtn).toHaveCount(0);

            const cancelBtn = popup.locator('.popup-button-cancel').first();
            await cancelBtn.click({ timeout: 3000 }).catch(() => {});
            await popup.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#28 — post-replace world-book sweep', () => {
    const CARD_A_NAME = 'Sable of the Watchtower';
    const CARD_A_BOOK = 'watchtower-lore';
    const CARD_A_DESCRIPTION = 'A steady watchtower captain in her forties. Grey at the temples, iron-quiet in a crisis, the calm voice on the wire when everyone else is shouting. Prefers black tea, hates surprises, memorizes every relief-shift roster by name.';
    const CARD_A_FIRST_MES = '*Sable does not rise from her chair.* "Report. Slowly. And close the door behind you — the wind pulls maps off the wall."';
    const CARD_A_ENTRIES = [
        {
            key: ['watchtower', 'the tower', 'watch'],
            comment: 'watchtower-brief',
            content: 'The Watchtower stands on the third promontory, staffed in three-hour rotations, with a fallback muster horn heard as far as the fishing terraces.',
            order: 100,
        },
        {
            key: ['relief', 'roster', 'shift'],
            comment: 'relief-schedule',
            content: 'Relief rotations run from dawn to midnight in six overlapping bands. Captain Sable knows every roster by heart and refuses paper copies "on principle".',
            order: 200,
        },
        {
            key: ['storm code', 'red code', 'code red'],
            comment: 'storm-codes',
            content: 'Storm Code Red means the reef has closed to skiffs. Code Orange means shore lights must be extinguished by the second bell.',
            order: 300,
        },
    ];

    const CARD_B_NAME = 'Nireth of the Long River';
    const CARD_B_BOOK = 'long-river-hymns';
    const CARD_B_DESCRIPTION = 'A river-guide in his late twenties. Sun-bronzed, freckled, always somehow damp. Sings under his breath when steering, apologizes to fish before he catches them, keeps an unbroken tally of every knot he has ever tied and untied.';
    const CARD_B_FIRST_MES = '*Nireth is coiling rope on the pier when you arrive.* "Late? No — I set the meeting hour by the second bird call, not the first. You are precisely as late as I planned."';
    const CARD_B_ENTRIES = [
        {
            key: ['long river', 'the river', 'river'],
            comment: 'river-geography',
            content: 'The Long River runs 900 leagues from the Cinderpines to the delta. Nireth has walked, poled, or rowed every navigable stretch and can name the current pattern at each ford.',
            order: 100,
        },
        {
            key: ['hymn', 'river hymn', 'hymns'],
            comment: 'river-hymns',
            content: 'River-guides sing the hymns as a mnemonic for hazards: verse one warns of the tearing shallows, verse two of the whirlpool at the Hangman\'s Bend, verse three of the false current near the sluice.',
            order: 200,
        },
        {
            key: ['guild', 'river guild', 'guild oath'],
            comment: 'guild-oath',
            content: 'The Guild of Long-River Guides binds its members to three oaths: never refuse a stranded rider, never touch the coin left as toll on the stones, never sing verse four before dawn.',
            order: 300,
        },
        {
            key: ['delta', 'the delta', 'salt-flats'],
            comment: 'delta-hazard',
            content: 'The delta is not a river-guide\'s territory. Passing the second sluice is considered a formal handoff to the salt-pilots, who charge triple and refuse tips.',
            order: 400,
        },
    ];

    function buildSweepCard(name, description, firstMes, bookName) {
        return {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            name,
            description,
            personality: '',
            scenario: '',
            first_mes: firstMes,
            mes_example: '',
            creator_notes: 'e2e fixture — world-book sweep',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['e2e', 'real-llm'],
            creator: 'luker-e2e',
            character_version: '1.0',
            data: {
                name,
                description,
                personality: '',
                scenario: '',
                first_mes: firstMes,
                mes_example: '',
                creator_notes: 'e2e fixture — world-book sweep',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: ['e2e', 'real-llm'],
                creator: 'luker-e2e',
                character_version: '1.0',
                extensions: {
                    world: bookName,
                },
                character_book: {
                    name: bookName,
                    entries: (bookName === CARD_A_BOOK ? CARD_A_ENTRIES : CARD_B_ENTRIES).map((e, i) => ({
                        keys: e.key,
                        secondary_keys: e.keysecondary || [],
                        comment: e.comment,
                        content: e.content,
                        constant: false,
                        selective: true,
                        insertion_order: e.order ?? 100,
                        enabled: true,
                        position: e.position ?? 'before_char',
                        extensions: {},
                        id: i,
                        priority: 10,
                    })),
                    extensions: {},
                },
            },
        };
    }

    function writeCardBPng(outPath) {
        const png = writePngCard(readSeedPng(), JSON.stringify(buildSweepCard(CARD_B_NAME, CARD_B_DESCRIPTION, CARD_B_FIRST_MES, CARD_B_BOOK)));
        writeFileSync(outPath, png);
        return outPath;
    }

    async function snap(page, testSlug, stepName) {
        const dir = test.info().outputPath('worldbook-sweep', testSlug);
        mkdirSync(dir, { recursive: true });
        if (typeof page._snapStepIdx !== 'number') page._snapStepIdx = 0;
        page._snapStepIdx += 1;
        const safeName = stepName.replace(/[^a-z0-9-]/gi, '_').toLowerCase();
        const file = resolve(dir, `${String(page._snapStepIdx).padStart(2, '0')}-${safeName}.png`);
        await page.screenshot({ path: file, fullPage: true });
        return file;
    }

    async function openReplaceWithFile(page, pngPath) {
        const charMgmtDropdown = page.locator('#char-management-dropdown');
        await expect(charMgmtDropdown).toBeVisible();
        const replaceIndex = await charMgmtDropdown.locator('option')
            .evaluateAll(options => options.findIndex(opt => opt.id === 'replace_update'));
        expect(replaceIndex).toBeGreaterThanOrEqual(0);
        await charMgmtDropdown.selectOption({ index: replaceIndex });
        const firstPopup = page.locator('dialog.popup[open]').last();
        await firstPopup.waitFor({ state: 'visible', timeout: 5000 });
        const fileBtn = firstPopup.locator('.popup-button-custom', { hasText: /Replace with File/i }).first();
        await fileBtn.click();
        await firstPopup.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        await page.locator('#character_replace_file').setInputFiles(pngPath);
    }

    async function sendStudioPromptAndWait(page, prompt, { expect: expectKind, timeoutMs = 90_000, retries = 2 } = {}) {
        const win = page.locator('.wbench .wb-win').first();
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const input = win.locator('.wb-composer textarea.wb-input').first();
                await input.waitFor({ state: 'visible', timeout: 5000 });
                await input.fill(prompt);
                const aiCountBefore = await win.locator('.wb-msg-ai').count();
                const sendBtn = win.locator('.wb-composer button.wb-send').first();
                await expect(sendBtn).toBeEnabled({ timeout: 10_000 });
                await sendBtn.click();
                if (expectKind === 'assistant') {
                    await expect.poll(async () => {
                        const liveCount = await win.locator('.wb-reads.is-live').count();
                        if (liveCount > 0) return false;
                        const count = await win.locator('.wb-msg-ai').count();
                        if (count <= aiCountBefore) return false;
                        const lastText = (await win.locator('.wb-msg-ai').last().textContent()) || '';
                        return lastText.trim().length > 20;
                    }, { timeout: timeoutMs, intervals: [200, 500] }).toBe(true);
                } else if (expectKind === 'diff') {
                    await win.locator('.wb-diff-card').last()
                        .waitFor({ state: 'visible', timeout: timeoutMs });
                } else {
                    throw new Error(`sendStudioPromptAndWait: unknown expectKind ${expectKind}`);
                }
                return;
            } catch (err) {
                if (attempt >= retries) throw err;
                const delayMs = 5000 * (attempt + 1);
                await win.locator('.wb-reads.is-live button').first().click().catch(() => {});
                await page.waitForTimeout(delayMs);
            }
        }
    }

    test('IMPORT: new book materializes + is bound, old book file survives on disk unbound', async ({ resources, page }) => {
        const slug = 'import';
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-worldbook-import')).path;
            const cardBPngPath = writeCardBPng(resolve(tmpDir, 'nireth.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'import' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeWorldBook({ dataRoot: server.dataRoot, name: CARD_A_BOOK, entries: CARD_A_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'sable-import.png',
                overrides: {
                    name: CARD_A_NAME,
                    description: CARD_A_DESCRIPTION,
                    first_mes: CARD_A_FIRST_MES,
                    extensions: { world: CARD_A_BOOK },
                    data: { extensions: { world: CARD_A_BOOK } },
                },
            });
            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, CARD_A_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await snap(page, slug, 'card-A-selected');
            expect((await page.locator('#character_world').inputValue()) || '').toBe(CARD_A_BOOK);

            const oldBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_A_BOOK}.json`);
            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_B_BOOK}.json`);
            expect(existsSync(oldBookPath)).toBe(true);
            expect(existsSync(newBookPath)).toBe(false);

            await openReplaceWithFile(page, cardBPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            await snap(page, slug, 'popup-three-choices');
            const importBtn = popup.locator('.popup-button-custom', {
                hasText: /Import new book|导入新世界书|匯入新世界書/,
            }).first();
            await expect(importBtn).toBeVisible();
            await importBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return Array.isArray(names) && names.includes(name);
            }, { name: CARD_B_BOOK }, { timeout: 15_000 });
            expect(existsSync(newBookPath), 'new book file must exist').toBe(true);
            expect(existsSync(oldBookPath), 'old book file must survive on disk').toBe(true);
            expect((await page.locator('#character_world').inputValue()) || '').toBe(CARD_B_BOOK);
            await snap(page, slug, 'after-import-new-book-bound');
        } finally {
            await mock.stop();
        }
    });

    test('KEEP: character fields update from new card, but the previous binding + book file are preserved verbatim', async ({ resources, page }) => {
        const slug = 'keep';
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-worldbook-keep')).path;
            const cardBPngPath = writeCardBPng(resolve(tmpDir, 'nireth.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'keep' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeWorldBook({ dataRoot: server.dataRoot, name: CARD_A_BOOK, entries: CARD_A_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'sable-keep.png',
                overrides: {
                    name: CARD_A_NAME,
                    description: CARD_A_DESCRIPTION,
                    first_mes: CARD_A_FIRST_MES,
                    extensions: { world: CARD_A_BOOK },
                    data: { extensions: { world: CARD_A_BOOK } },
                },
            });
            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, CARD_A_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await snap(page, slug, 'card-A-selected');
            const oldBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_A_BOOK}.json`);
            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_B_BOOK}.json`);
            const oldBookContentBefore = readFileSync(oldBookPath, 'utf8');

            await openReplaceWithFile(page, cardBPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            await snap(page, slug, 'popup-three-choices');
            const keepBtn = popup.locator('.popup-button-custom', {
                hasText: /Keep old book|保留旧世界书|保留舊世界書/,
            }).first();
            await expect(keepBtn).toBeVisible();
            await keepBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
            await page.waitForTimeout(1500);

            expect(existsSync(oldBookPath)).toBe(true);
            expect(readFileSync(oldBookPath, 'utf8')).toBe(oldBookContentBefore);
            expect(existsSync(newBookPath), 'new book must NOT be materialized').toBe(false);
            expect((await page.locator('#character_world').inputValue()) || '').toBe(CARD_A_BOOK);
            const nameField = page.locator('#character_name_pole');
            await expect(nameField).toHaveValue(CARD_B_NAME, { timeout: 5000 });
            await snap(page, slug, 'after-keep-fields-updated-book-preserved');
        } finally {
            await mock.stop();
        }
    });

    test('MERGE happy: complete diff + preview + review turn + edit lands on disk + close preserves it', async ({ resources, page }) => {
        test.setTimeout(300_000);
        const slug = 'merge-happy';
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-worldbook-merge')).path;
            const cardBPngPath = writeCardBPng(resolve(tmpDir, 'nireth.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'merge-happy' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeWorldBook({ dataRoot: server.dataRoot, name: CARD_A_BOOK, entries: CARD_A_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'sable-merge.png',
                overrides: {
                    name: CARD_A_NAME,
                    description: CARD_A_DESCRIPTION,
                    first_mes: CARD_A_FIRST_MES,
                    extensions: { world: CARD_A_BOOK },
                    data: { extensions: { world: CARD_A_BOOK } },
                },
            });
            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, CARD_A_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await snap(page, slug, 'card-A-selected');

            const oldBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_A_BOOK}.json`);
            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_B_BOOK}.json`);
            const oldBookContentBefore = readFileSync(oldBookPath, 'utf8');

            const reqBefore = mock.requests.length;
            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [
                            { name: 'wb_read', arguments: { path: '/scratch/post-replace/previous-book.json', offset: 1, limit: 200 } },
                            { name: 'wb_read', arguments: { path: '/scratch/post-replace/incoming-book.json', offset: 1, limit: 200 } },
                        ],
                    };
                }
                return {
                    text: 'Reviewed the replace diff from /scratch/post-replace/. The previous book stays untouched; the incoming long-river book materialized cleanly with all entries intact. Ready to migrate storm-codes when you confirm.',
                };
            });
            await openReplaceWithFile(page, cardBPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            await snap(page, slug, 'popup-three-choices');
            const mergeBtn = popup.locator('.popup-button-custom', {
                hasText: /Merge in AI Assistant|在 AI 助手中合并|在 AI 助手中合併/,
            }).first();
            await expect(mergeBtn).toBeVisible();
            await mergeBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            const studio = page.locator('.wbench .wb-win').first();
            await expect(studio).toBeVisible({ timeout: 30_000 });
            await expect(studio.locator('.wb-chat-title')).toHaveText(/^(AI Assistant|AI 助手|AI 问问|AI 問問)$/, { timeout: 10_000 });
            await snap(page, slug, 'studio-opened');

            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return Array.isArray(names) && names.includes(name);
            }, { name: CARD_B_BOOK }, { timeout: 15_000 });

            await expect.poll(async () => {
                const liveCount = await studio.locator('.wb-reads.is-live').count();
                if (liveCount > 0) return false;
                const text = (await studio.locator('.wb-msg-ai').last().textContent().catch(() => '')) || '';
                return text.includes('Reviewed the replace diff');
            }, { timeout: 60_000, intervals: [300, 500] }).toBe(true);
            mock.clearScriptedCompletion();

            const reviewReqs = mock.requests.slice(reqBefore).filter((r) => String(r?.url || '').includes('chat/completions'));
            expect(reviewReqs.length).toBeGreaterThanOrEqual(2);
            const reviewPayload = JSON.stringify(reviewReqs[1]?.body?.messages || []);
            expect(reviewPayload).toContain(CARD_A_BOOK);
            expect(reviewPayload).toContain(CARD_B_BOOK);
            expect(reviewPayload).toContain('The Watchtower stands on the third promontory');
            expect(reviewPayload).toContain('The Long River runs 900 leagues from the Cinderpines');
            await snap(page, slug, 'real-llm-review-turn-visible');

            mock.scriptCompletion(({ turn }) => {
                if (turn === 0) {
                    return {
                        toolCalls: [{
                            name: 'wb_write',
                            arguments: {
                                path: `/worldbooks/all/${CARD_B_BOOK}/entries/new.json`,
                                content: JSON.stringify({
                                    comment: 'storm-codes',
                                    key: ['storm code', 'red code', 'code red'],
                                    content: 'Storm Code Red means the reef has closed to skiffs. Code Orange means shore lights must be extinguished by the second bell.',
                                    disable: false,
                                    order: 400,
                                }, null, 2),
                            },
                        }],
                    };
                }
                return { text: 'Migrated the storm-codes entry into the incoming world book.' };
            });
            await sendStudioPromptAndWait(
                page,
                `Please migrate card A's storm-codes entry into "${CARD_B_BOOK}" now.`,
                { expect: 'diff', timeoutMs: 60_000 },
            );
            mock.clearScriptedCompletion();
            await snap(page, slug, 'diff-card-visible');

            await page.waitForFunction(async ({ bookName }) => {
                const ctx = window.Luker?.getContext?.();
                if (!ctx?.loadWorldInfo) return false;
                try {
                    const book = await ctx.loadWorldInfo(bookName);
                    if (!book?.entries) return false;
                    return Object.values(book.entries).some(e =>
                        String(e?.comment || '').toLowerCase().includes('storm')
                        || String(e?.content || '').toLowerCase().includes('code red')
                        || String(e?.content || '').toLowerCase().includes('code orange'));
                } catch { return false; }
            }, { bookName: CARD_B_BOOK }, { timeout: 15_000 });
            await snap(page, slug, 'edit-landed-on-disk');

            await expect(studio.locator('.wb-reads.is-live')).toHaveCount(0, { timeout: 30_000 });
            await studio.locator('.wb-titlebar .is-close').first().click();
            await expect(studio).toBeHidden({ timeout: 15_000 });

            expect(existsSync(newBookPath), 'new book file must survive close').toBe(true);
            expect(readFileSync(oldBookPath, 'utf8')).toBe(oldBookContentBefore);
            expect((await page.locator('#character_world').inputValue()) || '').toBe(CARD_B_BOOK);
            const persistedBook = JSON.parse(readFileSync(newBookPath, 'utf8'));
            expect(
                Object.values(persistedBook.entries).some(e =>
                    String(e?.comment || '').toLowerCase().includes('storm')
                    || String(e?.content || '').toLowerCase().includes('code red')),
                'migrated edit still on disk after close',
            ).toBe(true);
            await snap(page, slug, 'close-after-apply-persists');
        } finally {
            await mock.stop();
        }
    });

    test('MERGE + Change history Undo → rollback deletes the new book file and restores previous binding', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const slug = 'merge-rollback';
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-worldbook-rollback')).path;
            const cardBPngPath = writeCardBPng(resolve(tmpDir, 'nireth.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'merge-rollback' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeWorldBook({ dataRoot: server.dataRoot, name: CARD_A_BOOK, entries: CARD_A_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'sable-rollback.png',
                overrides: {
                    name: CARD_A_NAME,
                    description: CARD_A_DESCRIPTION,
                    first_mes: CARD_A_FIRST_MES,
                    extensions: { world: CARD_A_BOOK },
                    data: { extensions: { world: CARD_A_BOOK } },
                },
            });
            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, CARD_A_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await snap(page, slug, 'card-A-selected');

            const oldBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_A_BOOK}.json`);
            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_B_BOOK}.json`);
            const oldBookContentBefore = readFileSync(oldBookPath, 'utf8');

            mock.scriptReply('Ready to review the replacement world book.');
            await openReplaceWithFile(page, cardBPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            await snap(page, slug, 'popup-three-choices');
            const mergeBtn = popup.locator('.popup-button-custom', {
                hasText: /Merge in AI Assistant|在 AI 助手中合并|在 AI 助手中合併/,
            }).first();
            await mergeBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

            const studio = page.locator('.wbench .wb-win').first();
            await expect(studio).toBeVisible({ timeout: 30_000 });
            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return Array.isArray(names) && names.includes(name);
            }, { name: CARD_B_BOOK }, { timeout: 15_000 });
            expect(existsSync(newBookPath)).toBe(true);
            await snap(page, slug, 'studio-opened-book-materialized');

            await expect(studio.locator('.wb-reads.is-live')).toHaveCount(0, { timeout: 60_000 });
            await expect(studio.locator('.wb-msg-ai').first()).toBeVisible({ timeout: 60_000 });

            await openChangeHistory(page);
            await undoLatestHistoryEntry(page);
            await snap(page, slug, 'after-history-undo');

            await studio.locator('.wb-titlebar .is-close').first().click();
            await expect(studio).toBeHidden({ timeout: 15_000 });

            await page.waitForFunction(({ name }) => {
                const ctx = window.Luker?.getContext?.();
                const names = typeof ctx?.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
                return !(Array.isArray(names) && names.includes(name));
            }, { name: CARD_B_BOOK }, { timeout: 15_000 });
            expect(existsSync(newBookPath), 'new book file must be deleted').toBe(false);
            expect(existsSync(oldBookPath)).toBe(true);
            expect(readFileSync(oldBookPath, 'utf8')).toBe(oldBookContentBefore);
            expect((await page.locator('#character_world').inputValue()) || '').toBe(CARD_A_BOOK);
            await snap(page, slug, 'after-rollback-state-restored');
        } finally {
            await mock.stop();
        }
    });

    test('CANCEL: clicking Cancel on the popup makes NO disk / binding changes', async ({ resources, page }) => {
        const slug = 'cancel';
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-replace-worldbook-cancel')).path;
            const cardBPngPath = writeCardBPng(resolve(tmpDir, 'nireth.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'cancel' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeWorldBook({ dataRoot: server.dataRoot, name: CARD_A_BOOK, entries: CARD_A_ENTRIES });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'sable-cancel.png',
                overrides: {
                    name: CARD_A_NAME,
                    description: CARD_A_DESCRIPTION,
                    first_mes: CARD_A_FIRST_MES,
                    extensions: { world: CARD_A_BOOK },
                    data: { extensions: { world: CARD_A_BOOK } },
                },
            });
            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, CARD_A_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            await snap(page, slug, 'card-A-selected');

            const oldBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_A_BOOK}.json`);
            const newBookPath = resolve(server.dataRoot, 'default-user', 'worlds', `${CARD_B_BOOK}.json`);
            const oldBookContentBefore = readFileSync(oldBookPath, 'utf8');

            await openReplaceWithFile(page, cardBPngPath);
            const popup = await waitForReplaceChoicePopup(page);
            await snap(page, slug, 'popup-three-choices');
            const cancelBtn = popup.locator('.popup-button-cancel').first();
            await expect(cancelBtn).toBeVisible();
            await cancelBtn.click();
            await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
            await page.waitForTimeout(1000);

            expect(existsSync(newBookPath), 'new book must NOT be materialized').toBe(false);
            expect(existsSync(oldBookPath)).toBe(true);
            expect(readFileSync(oldBookPath, 'utf8')).toBe(oldBookContentBefore);
            await snap(page, slug, 'after-cancel-no-side-effects');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#31 — replace keeps every local binding', () => {
    const OLD_NAME = 'Ash the Cartographer';
    const OLD_AVATAR = 'ash-binding-preserve.png';
    const NEW_NAME = 'Briallen the Lighthouse Keeper';
    const BOUND_PRESET = 'Tidewatch';
    const PERSONA_AVATAR = 'dockhand-user.png';

    const OLD_BINDINGS = {
        luker: {
            chat_completion_preset: {
                presets: [{ name: BOUND_PRESET, preset: { temperature: 0.7 } }],
                defaultPresetName: BOUND_PRESET,
            },
            dedicated_personas: [{
                avatar: PERSONA_AVATAR,
                name: 'Dockhand',
                description: 'Waits at the quay.',
                position: 0,
                depth: 4,
                role: 0,
                lorebook: '',
                title: '',
            }],
        },
        orchestrator: {
            presetLibraries: { spec: { default: { name: 'Tidewatch Plan' } } },
            activePresetIds: { spec: 'default' },
            override: { mode: 'spec' },
        },
        memory_graph: {
            schemaOverride: [{ id: 'tide', label: 'Tide', tableColumns: ['title'] }],
            advancedOverride: { recallTopN: 7 },
        },
        card_app: { enabled: true, entry: 'index.js' },
    };

    function writeReplacementPng(outPath) {
        const data = {
            name: NEW_NAME,
            description: 'A weathered keeper of the eastern light.',
            personality: 'Patient.',
            scenario: 'You climb the spiral stair.',
            first_mes: '*The wick hisses.* "Close the hatch."',
            mes_example: '',
            creator_notes: 'e2e',
            system_prompt: 'Stay in scene.',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {},
        };
        const payload = { spec: 'chara_card_v2', spec_version: '2.0', ...data, data };
        writeFileSync(outPath, writePngCard(readSeedPng(), JSON.stringify(payload)));
        return outPath;
    }

    test('all five binding categories survive a replace with a binding-free card', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-31')).path;
            const replacementPath = writeReplacementPng(resolve(tmpDir, 'briallen.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'binding-preserve' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: OLD_AVATAR,
                overrides: { extensions: OLD_BINDINGS },
            });
            const cardAppDir = resolve(server.dataRoot, 'default-user/card-apps/ash-binding-preserve');
            mkdirSync(cardAppDir, { recursive: true });
            writeFileSync(resolve(cardAppDir, 'index.js'), 'export function init() {}\n');

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, OLD_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await openReplaceWithFileHelper(page, replacementPath);

            await expect.poll(() => {
                try {
                    const ext = readReplacedCardByName(server.dataRoot, NEW_NAME).extensions || {};
                    return [
                        ext.luker?.chat_completion_preset?.defaultPresetName || '',
                        ext.luker?.dedicated_personas?.[0]?.avatar || '',
                        ext.orchestrator?.override?.mode || '',
                        ext.memory_graph?.schemaOverride?.[0]?.id || '',
                        ext.card_app?.enabled === true ? 'on' : '',
                    ].join('|');
                } catch {
                    return 'pending';
                }
            }, { timeout: 30_000 }).toBe(`${BOUND_PRESET}|${PERSONA_AVATAR}|spec|tide|on`);

            const worldBookPopup = page.locator('dialog.popup[open]', { hasText: /Replace:|替换角色卡|替換角色卡/ }).last();
            await worldBookPopup.waitFor({ state: 'visible', timeout: 15_000 });
            await dismissAnyPopup(page, { maxRounds: 5, perRoundTimeoutMs: 2500 });

            const disk = readReplacedCardByName(server.dataRoot, NEW_NAME).extensions;
            expect(disk.luker?.chat_completion_preset?.presets?.[0]?.name).toBe(BOUND_PRESET);
            expect(disk.luker?.chat_completion_preset?.defaultPresetName).toBe(BOUND_PRESET);
            expect(disk.luker?.dedicated_personas?.[0]?.avatar).toBe(PERSONA_AVATAR);
            expect(disk.orchestrator?.override?.mode).toBe('spec');
            expect(disk.orchestrator?.activePresetIds?.spec).toBe('default');
            expect(Array.isArray(disk.memory_graph?.schemaOverride)).toBe(true);
            expect(disk.memory_graph?.schemaOverride?.[0]?.id).toBe('tide');
            expect(disk.memory_graph?.advancedOverride).toBeTruthy();
            expect(disk.card_app?.enabled).toBe(true);
            expect(disk.card_app?.entry).toBe('index.js');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await clickCharacterCard(page, NEW_NAME);
            const contextProbe = await page.evaluate(() => ({
                registerFn: typeof window.Luker?.getContext?.().registerCardBindingSlot,
            }));
            expect(contextProbe.registerFn).toBe('function');
            await page.waitForFunction((name) => {
                const optgroup = document.querySelector('#settings_preset_openai optgroup[data-luker-card-bound="1"]');
                return !!optgroup && Array.from(optgroup.querySelectorAll('option')).some(option => option.textContent === name);
            }, BOUND_PRESET, { timeout: 15_000 });
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#32 — replace binding conflict dialog', () => {
    const OLD_NAME = 'Ash the Cartographer';
    const NEW_NAME = 'Briallen the Lighthouse Keeper';
    const LOCAL_PRESET = 'Tidewatch';
    const INCOMING_PRESET = 'Beacon';
    const LOCAL_PERSONA_AVATAR = 'dockhand-user.png';
    const INCOMING_PERSONA_AVATAR = 'beacon-user.png';

    function writeReplacementPng(outPath) {
        const data = {
            name: NEW_NAME,
            description: 'A weathered keeper of the eastern light.',
            personality: 'Patient.',
            scenario: 'You climb the spiral stair.',
            first_mes: '*The wick hisses.*',
            mes_example: '',
            creator_notes: 'e2e',
            system_prompt: 'Stay in scene.',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets: [{ name: INCOMING_PRESET, preset: { temperature: 0.4 } }],
                        defaultPresetName: INCOMING_PRESET,
                    },
                    dedicated_personas: [{
                        avatar: INCOMING_PERSONA_AVATAR,
                        name: 'Beacon Keeper',
                        description: 'Tends the lamp.',
                        position: 0,
                        depth: 4,
                        role: 0,
                        lorebook: '',
                        title: '',
                    }],
                },
            },
        };
        const payload = { spec: 'chara_card_v2', spec_version: '2.0', ...data, data };
        writeFileSync(outPath, writePngCard(readSeedPng(), JSON.stringify(payload)));
        return outPath;
    }

    test('per-category choice: preset uses the new card, persona keeps the local value', async ({ resources, page }) => {
        const mock = await startMockLLM({});
        try {
            const tmpDir = (await resources.directory('luker-e2e-32')).path;
            const replacementPath = writeReplacementPng(resolve(tmpDir, 'briallen.png'));
            const server = await startServer({ scope: resources, batchKey: 'character', scenarioId: 'binding-conflict' });
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            writeEmbeddedCharacter({
                dataRoot: server.dataRoot,
                avatarFile: 'ash-binding-conflict.png',
                overrides: {
                    extensions: {
                        luker: {
                            chat_completion_preset: {
                                presets: [{ name: LOCAL_PRESET, preset: { temperature: 0.7 } }],
                                defaultPresetName: LOCAL_PRESET,
                            },
                            dedicated_personas: [{
                                avatar: LOCAL_PERSONA_AVATAR,
                                name: 'Dockhand',
                                description: 'Waits at the quay.',
                                position: 0,
                                depth: 4,
                                role: 0,
                                lorebook: '',
                                title: '',
                            }],
                        },
                    },
                },
            });

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, OLD_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await openReplaceWithFileHelper(page, replacementPath);

            const dialog = page.locator('dialog.popup[open]', {
                hasText: /Local bindings found on both cards|两张角色卡都有本地绑定|兩張角色卡都有本地繫結/,
            }).last();
            await dialog.waitFor({ state: 'visible', timeout: 15_000 });

            await dialog.locator('#card-binding-keep-bound-presets').uncheck();
            await dialog.locator('.popup-button-ok').click();
            await dialog.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {});
            const worldBookPopup = page.locator('dialog.popup[open]', { hasText: /Replace:|替换角色卡|替換角色卡/ }).last();
            await worldBookPopup.waitFor({ state: 'visible', timeout: 15_000 });
            await dismissAnyPopup(page, { maxRounds: 5, perRoundTimeoutMs: 2500 });

            const disk = readReplacedCardByName(server.dataRoot, NEW_NAME).extensions;
            expect(disk.luker?.chat_completion_preset?.presets?.map(preset => preset.name)).toEqual([INCOMING_PRESET]);
            expect(disk.luker?.dedicated_personas?.map(entry => entry.avatar)).toEqual([LOCAL_PERSONA_AVATAR]);

            const globalPersonaKeys = await page.evaluate(() => Object.keys(window.Luker.getContext().powerUserSettings?.personas || {}));
            expect(globalPersonaKeys).not.toContain(INCOMING_PERSONA_AVATAR);
            expect(globalPersonaKeys).not.toContain(LOCAL_PERSONA_AVATAR);
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#35 — replace renames card identity and chats', () => {
    const ASH_NAME = 'Ash the Cartographer';
    const ASH_AVATAR = 'ash-rename.png';
    const BRIALLEN_NAME = 'Briallen the Lighthouse Keeper';
    const BRIALLEN_DESCRIPTION = 'A weathered keeper of the eastern light, raised on the rocks beyond the reef. She knows every tide and every name carved into the lantern base.';

    function buildBriallenRenamePng(seedPng) {
        const payload = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            name: BRIALLEN_NAME,
            description: BRIALLEN_DESCRIPTION,
            personality: 'Patient. Sees patterns. Suspicious of unfamiliar lights at sea.',
            scenario: 'You climb the spiral stair as Briallen trims the wick.',
            first_mes: '*Briallen does not turn from the lantern.* "Close the hatch."',
            mes_example: '',
            creator_notes: 'e2e fixture — replace-rename',
            system_prompt: 'You are Briallen. Stay in scene.',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            data: {
                name: BRIALLEN_NAME,
                description: BRIALLEN_DESCRIPTION,
                personality: 'Patient. Sees patterns. Suspicious of unfamiliar lights at sea.',
                scenario: 'You climb the spiral stair as Briallen trims the wick.',
                first_mes: '*Briallen does not turn from the lantern.* "Close the hatch."',
                mes_example: '',
                creator_notes: 'e2e fixture — replace-rename',
                system_prompt: 'You are Briallen. Stay in scene.',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: ['rp', 'fixture'],
                creator: 'luker-e2e',
                character_version: '1.0',
                extensions: {},
            },
        };
        return writePngCard(seedPng, JSON.stringify(payload));
    }

    test('the replacement name drives the avatar file, chats folder, chat files and messages', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const tmpDir = (await resources.directory('luker-e2e-replace-rename')).path;
        const briallenPngPath = resolve(tmpDir, 'briallen-replace.png');
        writeFileSync(briallenPngPath, buildBriallenRenamePng(readSeedPng()));

        const server = await startServer({
            scope: resources,
            batchKey: 'character',
            scenarioId: 'replace-rename',
            extraConfig: { performance: { lazyLoadCharacters: true } },
        });
        try {
            markOnboarded({ dataRoot: server.dataRoot });
            disableTagImportPopup({ dataRoot: server.dataRoot });
            writeEmbeddedCharacter({ dataRoot: server.dataRoot, avatarFile: ASH_AVATAR });

            const oldCardAppDir = resolve(server.dataRoot, 'default-user', 'card-apps', 'ash-rename');
            mkdirSync(oldCardAppDir, { recursive: true });
            writeFileSync(resolve(oldCardAppDir, 'index.js'), 'export default {};\n');

            await awaitMainUI(page, server.baseURL);
            await clickCharacterCard(page, ASH_NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await page.evaluate(async () => {
                const mod = await import('/script.js');
                await mod.doNewChat();
                await mod.saveChatConditional?.();
            });
            await expect.poll(async () => (await getChatSnapshot(page)).chatId || '', { timeout: 10_000 })
                .toMatch(new RegExp(`^${ASH_NAME} - `));

            const before = await getChatSnapshot(page);
            expect(before.chatId, 'chat file name is set before replace').toBeTruthy();
            expect(before.messages?.length, 'new chat has its first message').toBeGreaterThanOrEqual(1);

            const expectedChatBase = `${BRIALLEN_NAME} - ${before.chatId.slice(`${ASH_NAME} - `.length)}`;
            const expectedChatFile = `${expectedChatBase}.jsonl`;

            await openReplaceWithFileHelper(page, briallenPngPath);

            const charsDir = resolve(server.dataRoot, 'default-user', 'characters');
            const chatsDir = resolve(server.dataRoot, 'default-user', 'chats');
            const newChatsDir = resolve(chatsDir, BRIALLEN_NAME);
            const newChatFiles = () => existsSync(newChatsDir)
                ? readdirSync(newChatsDir).filter(name => name.endsWith('.jsonl'))
                : [];

            await expect.poll(() => existsSync(resolve(charsDir, `${BRIALLEN_NAME}.png`)), { timeout: 30_000 })
                .toBe(true);
            await expect.poll(() => existsSync(resolve(charsDir, ASH_AVATAR)), { timeout: 10_000 })
                .toBe(false);
            await expect.poll(() => existsSync(newChatsDir), { timeout: 10_000 })
                .toBe(true);
            await expect.poll(() => existsSync(resolve(chatsDir, 'ash-rename')), { timeout: 10_000 })
                .toBe(false);
            await expect.poll(() => existsSync(resolve(newChatsDir, expectedChatFile)), { timeout: 15_000 })
                .toBe(true);

            await dismissAnyPopup(page);

            for (const name of newChatFiles()) {
                expect(name.startsWith(`${BRIALLEN_NAME} - `), `chat file ${name} carries the new character name`).toBe(true);
            }

            const renamedChatPath = resolve(newChatsDir, expectedChatFile);
            const lines = readFileSync(renamedChatPath, 'utf8').split('\n').filter(Boolean);
            const messages = lines.slice(1).map(line => JSON.parse(line));
            expect(messages.some(message => message?.mes?.includes('Ash looks up from a half-folded chart')), 'existing conversation survives the rename').toBe(true);
            expect(messages.some(message => message?.name === BRIALLEN_NAME), 'character messages carry the new name').toBe(true);
            expect(messages.some(message => message?.name === ASH_NAME), 'no character message keeps the old name').toBe(false);

            const newCardAppDir = resolve(server.dataRoot, 'default-user', 'card-apps', BRIALLEN_NAME);
            await expect.poll(() => existsSync(resolve(newCardAppDir, 'index.js')), { timeout: 10_000 })
                .toBe(true);
            expect(existsSync(oldCardAppDir), 'old CardApp directory is gone').toBe(false);

            const afterReplace = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId?.(),
                    pole: document.querySelector('#selected_chat_pole')?.value || '',
                    characters: ctx.characters.map(character => ({ avatar: character.avatar, name: character.name })),
                };
            });
            expect(afterReplace.characters, 'character list shows the renamed identity')
                .toContainEqual(expect.objectContaining({ avatar: `${BRIALLEN_NAME}.png`, name: BRIALLEN_NAME }));
            expect(afterReplace.characters.find(character => character.avatar === ASH_AVATAR), 'no entry keeps the replaced avatar').toBeUndefined();
            expect(afterReplace.chatId, 'current chat pointer follows the renamed chat file').toBe(expectedChatBase);
            expect(afterReplace.pole, 'selected chat pole follows the renamed chat file').toBe(expectedChatBase);

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterProgrammatic(page, BRIALLEN_NAME);
            await dismissAnyPopup(page);

            const afterReload = await getChatSnapshot(page);
            expect(afterReload.chatId, 'renamed chat pointer survives a reload').toBe(expectedChatBase);
            const rendered = await getRenderedChatTexts(page);
            expect(rendered.join('\n'), 'conversation still renders after the rename and reload').toContain('Ash looks up from a half-folded chart');
        } finally {
            await server.stop();
        }
    });
});
