import { test, expect } from '../../harness/playwright.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectLukerOption } from '../_lib/page.js';
import { openWorldInfoDrawer } from '../_lib/ui-worldinfo.js';

const BOOK_NAME = 'clean-edit-book';

function readBook(dataRoot) {
    return JSON.parse(readFileSync(resolve(dataRoot, 'default-user', 'worlds', `${BOOK_NAME}.json`), 'utf8'));
}

test.describe('#38 — World Info editor preserves untouched fields and drops legacy originalData', () => {
    test('editing content does not mutate selective/addMemo/useProbability/role/timed-effect fields or retain originalData', async ({ resources, page }) => {
        const server = await startServer({ scope: resources, batchKey: 'worldinfo', scenarioId: '38-clean-edit' });
        markOnboarded({ dataRoot: server.dataRoot });

        const initialEntry = {
            uid: 0,
            key: ['harbor'],
            keysecondary: [],
            comment: 'Harbor Watch',
            content: 'Initial watch log.',
            constant: false,
            vectorized: false,
            selective: false,
            selectiveLogic: 0,
            addMemo: false,
            order: 100,
            position: 1,
            disable: false,
            ignoreBudget: false,
            excludeRecursion: false,
            preventRecursion: false,
            matchPersonaDescription: false,
            matchCharacterDescription: false,
            matchCharacterPersonality: false,
            matchCharacterDepthPrompt: false,
            matchScenario: false,
            matchCreatorNotes: false,
            delayUntilRecursion: 0,
            probability: 100,
            useProbability: false,
            depth: 4,
            outletName: '',
            group: '',
            groupOverride: false,
            groupWeight: 100,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            useGroupScoring: null,
            automationId: '',
            role: 0,
            sticky: null,
            cooldown: null,
            delay: null,
            triggers: [],
            characterFilter: [],
            displayIndex: 0,
        };

        const worldsDir = resolve(server.dataRoot, 'default-user', 'worlds');
        mkdirSync(worldsDir, { recursive: true });
        writeFileSync(
            resolve(worldsDir, `${BOOK_NAME}.json`),
            JSON.stringify({
                entries: { '0': initialEntry },
                originalData: {
                    name: BOOK_NAME,
                    entries: [{ id: 0, uid: 0, keys: ['harbor'], content: 'Initial watch log.', selective: false, extensions: {} }],
                },
            }),
        );

        await awaitMainUI(page, server.baseURL);
        await openWorldInfoDrawer(page);
        await selectLukerOption(page, page.locator('#world_editor_select'), { label: BOOK_NAME });

        const row = page.locator('#world_popup_entries_list .world_entry[uid="0"]');
        await expect(row).toBeVisible();

        // Reading the legacy book strips originalData on disk immediately.
        await expect.poll(() => Object.hasOwn(readBook(server.dataRoot), 'originalData')).toBe(false);

        // Expand drawer and edit ONLY content.
        await row.locator('.inline-drawer-toggle').first().click();
        const contentBox = row.locator('textarea[name="content"]');
        await expect(contentBox).toBeVisible();

        const contentSaved = page.waitForResponse(
            (res) => /\/api\/worldinfo\/(edit|patch)$/.test(res.url()) && res.request().postDataJSON()?.name === BOOK_NAME,
        );
        await contentBox.fill('Updated watch log.');
        await contentBox.blur();
        expect((await contentSaved).ok()).toBe(true);

        const afterContentEdit = readBook(server.dataRoot);
        expect(Object.hasOwn(afterContentEdit, 'originalData')).toBe(false);
        expect(afterContentEdit.entries['0']).toEqual({
            ...initialEntry,
            content: 'Updated watch log.',
        });

        // Explicitly setting sticky and then clearing it stores null, never 0.
        const stickyInput = row.locator('input[name="sticky"]');
        const stickySet = page.waitForResponse(
            (res) => /\/api\/worldinfo\/(edit|patch)$/.test(res.url()) && res.request().postDataJSON()?.name === BOOK_NAME,
        );
        await stickyInput.fill('3');
        expect((await stickySet).ok()).toBe(true);
        expect(readBook(server.dataRoot).entries['0'].sticky).toBe(3);

        const stickyCleared = page.waitForResponse(
            (res) => /\/api\/worldinfo\/(edit|patch)$/.test(res.url()) && res.request().postDataJSON()?.name === BOOK_NAME,
        );
        await stickyInput.fill('');
        expect((await stickyCleared).ok()).toBe(true);
        expect(readBook(server.dataRoot).entries['0'].sticky).toBeNull();

        // Explicitly entering a secondary keyword enables selective on that entry.
        const secondaryTextarea = row.locator('textarea[name="keysecondary"]');
        await expect(secondaryTextarea).toBeVisible();
        const keySaved = page.waitForResponse(
            (res) => /\/api\/worldinfo\/(edit|patch)$/.test(res.url()) && res.request().postDataJSON()?.name === BOOK_NAME,
        );
        await secondaryTextarea.fill('lantern');
        await secondaryTextarea.blur();
        expect((await keySaved).ok()).toBe(true);
        expect(readBook(server.dataRoot).entries['0'].keysecondary).toEqual(['lantern']);
        expect(readBook(server.dataRoot).entries['0'].selective).toBe(true);

        // Explicitly editing probability enables useProbability on that entry.
        const probInput = row.locator('input[name="probability"]');
        const probSaved = page.waitForResponse(
            (res) => /\/api\/worldinfo\/(edit|patch)$/.test(res.url()) && res.request().postDataJSON()?.name === BOOK_NAME,
        );
        await probInput.fill('55');
        expect((await probSaved).ok()).toBe(true);
        expect(readBook(server.dataRoot).entries['0'].probability).toBe(55);
        expect(readBook(server.dataRoot).entries['0'].useProbability).toBe(true);
        expect(Object.hasOwn(readBook(server.dataRoot), 'originalData')).toBe(false);
    });
});
