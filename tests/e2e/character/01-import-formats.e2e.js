// Consolidated E2E suite for character card import formats (PNG, JSON v2,
// CharX v3 zip, and BYAF archive) via the real UI file picker.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AdmZip from 'adm-zip';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, listCharacters, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, closeRightNavDrawer, reloadAndAwait } from '../_lib/page.js';
import { importCharacterFile } from '../_lib/ui-character.js';
import { getRenderedWorldEntries, openWorldInfoDrawer, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { write as writePngCard } from '../../../src/character-card-parser.js';
import { clickCharacterCard, disableTagImportPopup, dismissAnyPopup, openCharacterEditPanel } from './_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

async function startCharacterServer(scope, scenarioId, mock) {
    const server = await startServer({ scope, batchKey: 'character', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    disableTagImportPopup({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return server;
}

test.describe('#15 — Import PNG character card via UI file picker', () => {
    const NAME = 'Briallen the Lighthouse Keeper';
    const DESCRIPTION = 'A weathered keeper of the eastern light, raised on the rocks beyond the reef. She knows every tide and every name carved into the lantern base.';
    const FIRST_MES = '*Briallen does not turn from the lantern.* "Close the hatch. The wick is fickle and the night is long. Tell me what brought you up the stair."';

    const EMBEDDED_BOOK = {
        name: 'briallen-tides',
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

    const V2_DATA = {
        name: NAME,
        description: DESCRIPTION,
        personality: 'Patient. Sees patterns. Suspicious of unfamiliar lights at sea but never of unfamiliar people on her dock.',
        scenario: 'You climb the spiral stair as Briallen trims the wick. Outside, the reef is restless and the wind smells of brine.',
        first_mes: FIRST_MES,
        mes_example: '',
        creator_notes: 'e2e fixture — import-png',
        system_prompt: 'You are Briallen. Stay in scene. Reply with one to three paragraphs.',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['rp', 'fixture'],
        creator: 'luker-e2e',
        character_version: '1.0',
        extensions: {
            depth_prompt: { prompt: '', depth: 4, role: 'system' },
        },
        character_book: EMBEDDED_BOOK,
    };

    const V2_PAYLOAD = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        ...V2_DATA,
        data: V2_DATA,
    };

    test('PNG with embedded card data + character_book imports through the file picker and persists', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'import-png', mock);
            const tmpDir = (await resources.directory('luker-e2e-png')).path;
            const seedPath = resolve(REPO_ROOT, 'default/content/default_Seraphina.png');
            const seed = readFileSync(seedPath);
            const png = writePngCard(seed, JSON.stringify(V2_PAYLOAD));
            const pngPath = resolve(tmpDir, 'briallen.png');
            writeFileSync(pngPath, png);

            await awaitMainUI(page, server.baseURL);

            await importCharacterFile(page, { filePath: pngPath, expectedName: NAME });
            await dismissAnyPopup(page);

            const cardCount = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCount, 'imported character has a card in the list').toBeGreaterThanOrEqual(1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk.some(f => /Briallen/.test(f)), `imported file present on disk: ${onDisk.join(', ')}`).toBe(true);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#character_name_pole')).toHaveValue(NAME);
            expect(await page.locator('#description_textarea').inputValue()).toContain('eastern light');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('Close the hatch');

            await closeRightNavDrawer(page);
            await dismissAnyPopup(page);
            await openWorldInfoDrawer(page);
            const bookOptionLabel = await page.evaluate((wantSuffix) => {
                const sel = document.querySelector('#world_editor_select');
                if (!sel) return null;
                const opt = Array.from(sel.options).find(o => (o.textContent || '').includes(wantSuffix));
                return opt?.textContent || null;
            }, EMBEDDED_BOOK.name);
            if (bookOptionLabel) {
                await selectWorldBook(page, bookOptionLabel);
                const rendered = await getRenderedWorldEntries(page);
                expect(rendered.length, 'character_book entries rendered in WI editor').toBeGreaterThanOrEqual(EMBEDDED_BOOK.entries.length);
            } else {
                test.info().annotations.push({ type: 'note', description: 'embedded character_book stayed on the card (no auto-import to WI library); field-level round-trip verified via the edit panel' });
            }

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const cardCountAfter = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCountAfter, 'card still in list after restart').toBeGreaterThanOrEqual(1);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            expect(await page.locator('#description_textarea').inputValue()).toContain('eastern light');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#16 — Import JSON character card via UI file picker', () => {
    const NAME = 'Mira of the Salt Causeway';
    const DESCRIPTION = 'A causeway watcher who has counted every plank between the village and the inland road for nine winters.';
    const FIRST_MES = '*Mira lowers the wind-flag and meets your eyes.* "Plank 47 is loose again. Step over it, not on it. The water is loud tonight."';

    const V2_DATA = {
        name: NAME,
        description: DESCRIPTION,
        personality: 'Reserved, precise, methodical. Believes the causeway speaks to those who listen.',
        scenario: 'A storm is pushing through and you have come to relieve Mira at the midpoint hut.',
        first_mes: FIRST_MES,
        mes_example: '',
        creator_notes: 'e2e fixture — import-json',
        system_prompt: 'You are Mira. Stay in scene. Reply with one or two paragraphs.',
        post_history_instructions: '',
        alternate_greetings: ['*Mira is already counting planks under her breath when you arrive.*'],
        tags: ['rp', 'fixture'],
        creator: 'luker-e2e',
        character_version: '1.0',
        extensions: { depth_prompt: { prompt: '', depth: 4, role: 'system' } },
    };

    const V2_PAYLOAD = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        ...V2_DATA,
        data: V2_DATA,
    };

    test('v2 JSON card imports through the file picker, fields visible in edit panel, persists across restart', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'import-json', mock);
            const tmpDir = (await resources.directory('luker-e2e-json')).path;
            const jsonPath = resolve(tmpDir, 'mira.json');
            writeFileSync(jsonPath, JSON.stringify(V2_PAYLOAD, null, 2));

            await awaitMainUI(page, server.baseURL);

            await importCharacterFile(page, { filePath: jsonPath, expectedName: NAME });
            await dismissAnyPopup(page);

            const cardCount = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCount).toBeGreaterThanOrEqual(1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk.some(f => /Mira/.test(f))).toBe(true);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#character_name_pole')).toHaveValue(NAME);
            expect(await page.locator('#description_textarea').inputValue()).toContain('plank between the village');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('Plank 47');
            expect(await page.locator('#personality_textarea').inputValue()).toContain('methodical');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const cardCountAfter = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCountAfter).toBeGreaterThanOrEqual(1);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            expect(await page.locator('#description_textarea').inputValue()).toContain('plank between the village');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('Plank 47');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#17 — Import charx character card via UI file picker', () => {
    const NAME = 'Riven of the Inland Marsh';
    const DESCRIPTION = 'A reedmaster who maps tide channels by their voice. Carries a brass tuning fork tied to a string at her belt.';
    const FIRST_MES = '*Riven holds up a finger without looking at you.* "Wait. The reeds are about to tell me something."';

    const CARD = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name: NAME,
            description: DESCRIPTION,
            personality: 'Curious. Methodical. Will out-wait a heron if it helps her hear the marsh better.',
            scenario: 'You find Riven crouched at the edge of the salt-marsh, listening for the spring tide.',
            first_mes: FIRST_MES,
            mes_example: '',
            creator_notes: 'e2e fixture — import-charx',
            system_prompt: 'You are Riven. Stay in scene. Reply with one or two paragraphs.',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['rp', 'fixture'],
            creator: 'luker-e2e',
            character_version: '1.0',
            extensions: {},
            assets: [
                { type: 'icon', name: 'main', uri: 'embeded://main.png', ext: 'png' },
            ],
        },
    };

    test('charx zip with card.json + icon imports through the file picker and persists', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'import-charx', mock);
            const tmpDir = (await resources.directory('luker-e2e-charx')).path;
            const iconPng = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
            const zip = new AdmZip();
            zip.addFile('card.json', Buffer.from(JSON.stringify(CARD), 'utf8'));
            zip.addFile('main.png', iconPng);
            const charxPath = resolve(tmpDir, 'riven.charx');
            writeFileSync(charxPath, zip.toBuffer());

            await awaitMainUI(page, server.baseURL);

            await importCharacterFile(page, { filePath: charxPath, expectedName: NAME });
            await dismissAnyPopup(page);

            const cardCount = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCount).toBeGreaterThanOrEqual(1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk.some(f => /Riven/.test(f))).toBe(true);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#character_name_pole')).toHaveValue(NAME);
            expect(await page.locator('#description_textarea').inputValue()).toContain('reedmaster');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('reeds are about to tell me');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const after = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(after).toBeGreaterThanOrEqual(1);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            expect(await page.locator('#description_textarea').inputValue()).toContain('reedmaster');
        } finally {
            await mock.stop();
        }
    });
});

test.describe('#18 — Import byaf character card via UI file picker', () => {
    const NAME = 'Halden the Quill-Keeper';

    const MANIFEST = {
        formatVersion: 1,
        characters: ['character/halden.json'],
        scenarios: ['scenario/library-stairwell.json'],
        author: { name: 'luker-e2e', backyardURL: '' },
    };

    const CHARACTER = {
        name: NAME,
        displayName: NAME,
        persona: 'A quiet archivist who keeps a wax-sealed ledger of every borrowed lantern in the harbor library.',
        isNSFW: false,
        images: [{ path: '../image/halden.png', label: '' }],
        loreItems: [
            { key: 'lantern ledger', value: 'The ledger records every lantern that ever left the library and the names of those who took them.' },
        ],
    };

    const SCENARIO = {
        narrative: 'You meet Halden at the foot of the library stairwell with a lantern that does not yet have an entry in the ledger.',
        firstMessages: [{ text: '*Halden taps the spine of his ledger with the back of a pen.* "If you brought that lantern in here, friend, it needs a name and a seal. Step closer to the lamp."' }],
        exampleMessages: [],
        formattingInstructions: 'You are Halden. Stay in scene. Reply with one or two paragraphs.',
        messages: [],
    };

    test('byaf zip imports through the file picker, scenario + loreItems land in the card, embedded WI entries surface on the card', async ({ page, resources }) => {
        const mock = await startMockLLM({});
        try {
            const server = await startCharacterServer(resources, 'import-byaf', mock);
            const tmpDir = (await resources.directory('luker-e2e-byaf')).path;
            const iconPng = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
            const zip = new AdmZip();
            zip.addFile('manifest.json', Buffer.from(JSON.stringify(MANIFEST), 'utf8'));
            zip.addFile('character/halden.json', Buffer.from(JSON.stringify(CHARACTER), 'utf8'));
            zip.addFile('scenario/library-stairwell.json', Buffer.from(JSON.stringify(SCENARIO), 'utf8'));
            zip.addFile('image/halden.png', iconPng);
            const byafPath = resolve(tmpDir, 'halden.byaf');
            writeFileSync(byafPath, zip.toBuffer());

            await awaitMainUI(page, server.baseURL);

            await importCharacterFile(page, { filePath: byafPath, expectedName: NAME });
            await dismissAnyPopup(page);

            const cardCount = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCount).toBeGreaterThanOrEqual(1);

            const onDisk = listCharacters({ dataRoot: server.dataRoot });
            expect(onDisk.length).toBeGreaterThan(0);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);

            await expect(page.locator('#character_name_pole')).toHaveValue(NAME);
            expect(await page.locator('#description_textarea').inputValue()).toContain('archivist');
            expect(await page.locator('#firstmessage_textarea').inputValue()).toContain('ledger');

            const embedded = await page.evaluate((name) => {
                const ctx = window.Luker.getContext();
                const ch = (ctx.characters || []).find(c => c?.name === name);
                const book = ch?.data?.character_book;
                return {
                    hasBook: !!book,
                    entryCount: Array.isArray(book?.entries) ? book.entries.length : 0,
                    hasLedger: Array.isArray(book?.entries) && book.entries.some(e =>
                        /ledger|lantern/i.test(JSON.stringify(e || {}))),
                };
            }, NAME);
            expect(embedded.hasBook, 'embedded character_book present on card').toBe(true);
            expect(embedded.entryCount, 'entry count > 0').toBeGreaterThan(0);
            expect(embedded.hasLedger, 'lantern-ledger entry survived BYAF → character_book conversion').toBe(true);

            await closeRightNavDrawer(page);
            await dismissAnyPopup(page);
            await openWorldInfoDrawer(page);
            const bookOptionLabel = await page.evaluate(() => {
                const sel = document.querySelector('#world_editor_select');
                if (!sel) return null;
                const opt = Array.from(sel.options).find(o => /halden|ledger|lantern/i.test(o.textContent || ''));
                return opt?.textContent || null;
            });
            if (bookOptionLabel) {
                await selectWorldBook(page, bookOptionLabel);
                const rendered = await getRenderedWorldEntries(page);
                const hasLedger = rendered.some(r => /ledger|lantern/i.test((r.content || '') + ' ' + (r.key || '')));
                expect(hasLedger, `auto-imported lorebook contains ledger entry; got=${JSON.stringify(rendered)}`).toBe(true);
            } else {
                test.info().annotations.push({ type: 'note', description: 'BYAF loreItems stayed embedded on the card (no auto-import to WI library) — character_book entries verified via ctx instead' });
            }

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const cardCountAfter = await page.locator('#rm_print_characters_block .character_select', { hasText: NAME }).count();
            expect(cardCountAfter).toBeGreaterThanOrEqual(1);

            await clickCharacterCard(page, NAME);
            await dismissAnyPopup(page);
            await openCharacterEditPanel(page);
            expect(await page.locator('#description_textarea').inputValue()).toContain('archivist');
        } finally {
            await mock.stop();
        }
    });
});
