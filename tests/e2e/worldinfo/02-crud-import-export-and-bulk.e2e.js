// Consolidated E2E suite for World Info import/export round-trip and toolbar
// bulk-edit persistence across restarts.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded, writeWorldBook } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import {
    deleteSelectedWorldBook,
    exportSelectedWorldBook,
    importWorldBook,
    openWorldInfoDrawer,
} from '../_lib/ui-worldinfo.js';

async function openBookInEditor(page, bookName) {
    await openWorldInfoDrawer(page);
    await page.locator('#world_editor_select').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return false;
        return Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
    }, bookName, { timeout: 15_000 });
    const optionValue = await page.evaluate((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return null;
        for (const option of Array.from(select.options)) {
            if (String(option.textContent || '').trim() === wanted) return option.value;
        }
        return null;
    }, bookName);
    if (!optionValue) throw new Error(`no editor-dropdown option matches "${bookName}"`);
    let rendered = false;
    for (let attempt = 0; attempt < 3 && !rendered; attempt++) {
        await page.evaluate((value) => {
            const jq = window.jQuery || window.$;
            if (!jq) throw new Error('jQuery missing');
            jq('#world_editor_select').val(value).trigger('change');
        }, optionValue);
        try {
            await page.locator('#world_popup_entries_list .world_entry').first().waitFor({ state: 'visible', timeout: 6_000 });
            rendered = true;
        } catch { /* retry */ }
    }
    if (!rendered) throw new Error(`book "${bookName}" entries did not render after 3 retries`);
}

test.describe.serial('#29 — WI import/export round-trip via real toolbar', () => {
    const FIVE_ENTRIES = [
        {
            key: ['cliff-path', 'cliff'],
            comment: 'cliff-path-entry',
            content: 'The cliff path from Bryn town to the lighthouse follows the old goat trail; sheer drop on the seaward side, loose shale underfoot.',
            order: 100,
        },
        {
            key: ['gull rocks'],
            comment: 'gull-rocks-entry',
            content: 'The gull rocks emerge two hours either side of low tide. Locals time their crab harvest by them.',
            order: 110,
        },
        {
            key: ['lantern oil', 'oil'],
            keysecondary: ['lighthouse'],
            comment: 'lantern-oil-entry',
            content: 'Lantern oil for the Bryn lighthouse comes in 5-gallon casks from the inland refinery; supply lasts roughly six weeks.',
            selectiveLogic: 3,
            order: 120,
        },
        {
            key: [],
            comment: 'always-on-keeper',
            content: 'The keeper of the Bryn lighthouse has held the post for eleven years; her predecessors all died at sea or on the cliff path.',
            constant: true,
            order: 130,
        },
        {
            key: ['storm-watch'],
            comment: 'storm-watch-entry',
            content: 'During storm watches, the harbor bell rings three times at the start of each hour. Failure to ring means the bellringer has been swept off the platform.',
            order: 140,
            depth: 8,
            preventRecursion: true,
        },
    ];

    const BOOK_NAME = 'bryn-export-source';
    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/export-roundtrip' });
        mock = await startMockLLM();
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'export-roundtrip' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeWorldBook({ dataRoot: server.dataRoot, name: BOOK_NAME, entries: FIVE_ENTRIES });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    async function readEditorComments(page) {
        return page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => r.querySelector('input[name="comment"], textarea[name="comment"]')?.value || '');
        });
    }

    async function listDropdownLabels(page) {
        return page.evaluate(() => {
            const select = document.querySelector('#world_editor_select');
            if (!select) return [];
            return Array.from(select.options).map(o => String(o.textContent || '').trim()).filter(Boolean);
        });
    }

    test('export → delete → re-import via real UI gestures yields the same entries', async ({ page }, testInfo) => {
        await awaitMainUI(page, server.baseURL);

        await openBookInEditor(page, BOOK_NAME);
        const originalComments = (await readEditorComments(page)).sort();
        expect(originalComments).toEqual([
            'always-on-keeper',
            'cliff-path-entry',
            'gull-rocks-entry',
            'lantern-oil-entry',
            'storm-watch-entry',
        ]);

        const download = await exportSelectedWorldBook(page);
        const exportedPath = testInfo.outputPath(`${BOOK_NAME}.json`);
        await download.saveAs(exportedPath);
        expect(existsSync(exportedPath), 'expected the export download to land on disk').toBe(true);
        const exportedJson = JSON.parse(readFileSync(exportedPath, 'utf8'));
        const exportedComments = Object.values(exportedJson.entries || {}).map(e => e.comment).sort();
        expect(exportedComments).toEqual(originalComments);

        await deleteSelectedWorldBook(page);
        await page.waitForFunction((wanted) => {
            const select = document.querySelector('#world_editor_select');
            if (!select) return false;
            return !Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
        }, BOOK_NAME, { timeout: 15_000 });
        const afterDeleteLabels = await listDropdownLabels(page);
        expect(afterDeleteLabels).not.toContain(BOOK_NAME);

        try {
            await importWorldBook(page, { filePath: exportedPath, expectedName: BOOK_NAME, timeoutMs: 45_000 });
        } catch (err) {
            await page.screenshot({ path: testInfo.outputPath('worldbook-import.png'), fullPage: true });
            const diag = await page.evaluate(() => ({
                fileInput: !!document.querySelector('#world_import_file'),
                fileInputClass: document.querySelector('#world_import_file')?.className || '',
                dropdownOptions: Array.from(document.querySelectorAll('#world_editor_select option')).map(o => String(o.textContent || '').trim()),
                toastErrors: Array.from(document.querySelectorAll('.toast-error, .toast-warning')).map(t => t.textContent?.trim()),
                visiblePopups: Array.from(document.querySelectorAll('.popup:visible, .popup.shown')).map(p => p.textContent?.slice(0, 100)),
            }));
            throw new Error(`import failed: ${JSON.stringify(diag)} — ${err.message}`);
        }
        const afterImportLabels = await listDropdownLabels(page);
        expect(afterImportLabels).toContain(BOOK_NAME);

        await openBookInEditor(page, BOOK_NAME);
        const reimportedComments = (await readEditorComments(page)).sort();
        expect(reimportedComments).toEqual(originalComments);
    });

    test('re-imported book survives a server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        await openBookInEditor(page, BOOK_NAME);
        const comments = (await readEditorComments(page)).sort();
        expect(comments).toEqual([
            'always-on-keeper',
            'cliff-path-entry',
            'gull-rocks-entry',
            'lantern-oil-entry',
            'storm-watch-entry',
        ]);
    });
});

test.describe.serial('#30 — WI bulk edit via the real toolbar', () => {
    const BULK_ENTRIES = [
        { key: ['mountain'], comment: 'mountain-pass', content: 'The northern pass is closed from first snow until thaw.', depth: 4, order: 100 },
        { key: ['coastal'], comment: 'coastal-route', content: 'The coastal route runs fast in summer but freezes the carts in winter.', depth: 4, order: 110 },
        { key: ['fenland'], comment: 'fenland-ford', content: 'Fenland ford is impassable after three days of rain.', depth: 0, order: 120 },
        { key: ['ridgeline'], comment: 'ridgeline-trail', content: 'Ridgeline trail offers the longest view but exposes travelers to the wind.', depth: 4, order: 130 },
        { key: ['estuary'], comment: 'estuary-crossing', content: 'The estuary can only be forded two hours either side of low tide.', depth: 0, order: 140 },
    ];

    const BOOK_NAME = 'bulk-edit-routes';
    let scope;
    let server;
    let mock;

    function readBookFromDisk(dataRoot, bookName, handle = 'default-user') {
        const path = resolve(dataRoot, handle, 'worlds', `${bookName}.json`);
        return JSON.parse(readFileSync(path, 'utf8'));
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/bulk-edit' });
        mock = await startMockLLM();
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'bulk-edit' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeWorldBook({ dataRoot: server.dataRoot, name: BOOK_NAME, entries: BULK_ENTRIES });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('bulk-select + Injection Depth = 9 lands on disk for every entry', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openBookInEditor(page, BOOK_NAME);

        const original = readBookFromDisk(server.dataRoot, BOOK_NAME);
        expect(Object.keys(original.entries)).toHaveLength(5);
        const originalDepths = Object.values(original.entries).map(e => e.depth).sort((a, b) => a - b);
        expect(originalDepths).toEqual([0, 0, 4, 4, 4]);

        const selectPageBtn = page.locator('#world_entries_select_page');
        await selectPageBtn.waitFor({ state: 'visible', timeout: 5000 });
        await selectPageBtn.click();
        await page.waitForFunction(() => {
            const status = document.querySelector('#world_entry_bulk_status');
            return status && /5/.test(String(status.textContent || ''));
        }, { timeout: 5000 });

        const bulkBtn = page.locator('#world_entries_bulk_set_field');
        await bulkBtn.waitFor({ state: 'visible', timeout: 5000 });
        await bulkBtn.click();
        const menu = page.locator('#world_bulk_set_field_menu');
        await menu.waitFor({ state: 'visible', timeout: 5000 });

        const depthLeaf = menu.locator('.world_bulk_field_menu_item', { hasText: 'Injection Depth' }).first();
        await depthLeaf.waitFor({ state: 'visible', timeout: 5000 });
        await depthLeaf.click();

        const popup = page.locator('.popup:visible').last();
        await popup.waitFor({ state: 'visible', timeout: 5000 });
        const numberInput = popup.locator('input[type="number"]').first();
        await numberInput.waitFor({ state: 'visible', timeout: 5000 });
        await numberInput.fill('9');
        const applyBtn = popup.locator('.popup-button-custom', { hasText: /Apply/i }).first();
        await applyBtn.waitFor({ state: 'visible', timeout: 5000 });
        await applyBtn.click();
        await popup.waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {});

        await page.waitForFunction(() => {
            const status = document.querySelector('#world_entry_bulk_status');
            return status !== null;
        }, { timeout: 5000 });
        await page.waitForTimeout(500);

        const afterSave = readBookFromDisk(server.dataRoot, BOOK_NAME);
        const newDepths = Object.values(afterSave.entries).map(e => e.depth).sort((a, b) => a - b);
        expect(newDepths, 'bulk edit should set depth=9 on every entry').toEqual([9, 9, 9, 9, 9]);

        const comments = Object.values(afterSave.entries).map(e => e.comment).sort();
        expect(comments).toEqual([
            'coastal-route',
            'estuary-crossing',
            'fenland-ford',
            'mountain-pass',
            'ridgeline-trail',
        ]);
    });

    test('bulk edit survives a server restart', async ({ page }) => {
        await server.restart();
        await awaitMainUI(page, server.baseURL);

        const reloaded = readBookFromDisk(server.dataRoot, BOOK_NAME);
        expect(Object.keys(reloaded.entries)).toHaveLength(5);
        for (const entry of Object.values(reloaded.entries)) {
            expect(entry.depth).toBe(9);
        }
    });
});

test.describe.serial('#31 — WI custom-order drag handle click and reorder', () => {
    const ORDER_ENTRIES = Array.from({ length: 8 }, (_, index) => ({
        key: [`beacon-${index}`],
        comment: `beacon-${index}`,
        content: `Harbor beacon station number ${index}.`,
        order: 100 + index,
    }));

    const BOOK_NAME = 'custom-order-drag';
    let scope;
    let server;
    let mock;

    function readBookFromDisk(dataRoot, bookName, handle = 'default-user') {
        const path = resolve(dataRoot, handle, 'worlds', `${bookName}.json`);
        return JSON.parse(readFileSync(path, 'utf8'));
    }

    async function readEditorComments(page) {
        return page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#world_popup_entries_list .world_entry'));
            return rows.map(r => r.querySelector('input[name="comment"], textarea[name="comment"]')?.value || '');
        });
    }

    async function switchToCustomSort(page) {
        const customValue = await page.evaluate(() => {
            const opt = document.querySelector('#world_info_sort_order option[data-rule="custom"]');
            return opt ? opt.value : null;
        });
        expect(customValue, 'expected custom sort option in #world_info_sort_order').toBeTruthy();
        await page.evaluate((value) => {
            const jq = window.jQuery || window.$;
            if (!jq) throw new Error('jQuery missing');
            jq('#world_info_sort_order').val(value).trigger('change');
        }, customValue);
        await page.locator('#world_popup_entries_list .world_entry .drag-handle').first().waitFor({ state: 'visible', timeout: 5000 });
    }

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'worldinfo/custom-order-drag' });
        mock = await startMockLLM();
        server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'custom-order-drag' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        writeWorldBook({ dataRoot: server.dataRoot, name: BOOK_NAME, entries: ORDER_ENTRIES });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('clicking drag handles does not jump entries to top or bottom', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openBookInEditor(page, BOOK_NAME);
        await switchToCustomSort(page);

        const initialOrder = ORDER_ENTRIES.map(e => e.comment);
        expect(await readEditorComments(page)).toEqual(initialOrder);

        // Click a handle in the upper half and a handle in the lower half of the list.
        for (const index of [2, 5]) {
            const handle = page.locator('#world_popup_entries_list .world_entry .drag-handle').nth(index);
            await handle.scrollIntoViewIfNeeded();
            await handle.click();
            await expect(page.locator('.world-info-drag-ghost')).toHaveCount(0);
            await expect(page.locator('.world-info-drop-indicator')).toHaveCount(0);
            expect(await readEditorComments(page), `clicking drag handle at index ${index} must keep order`).toEqual(initialOrder);
        }

        // Dragging away and returning onto the original row before releasing also keeps order.
        const handle1 = page.locator('#world_popup_entries_list .world_entry .drag-handle').nth(1);
        const row3 = page.locator('#world_popup_entries_list .world_entry').nth(3);
        await handle1.scrollIntoViewIfNeeded();
        const box1 = await handle1.boundingBox();
        const box3 = await row3.boundingBox();
        expect(box1 && box3).toBeTruthy();

        await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2);
        await page.mouse.down();
        await page.mouse.move(box1.x + box1.width / 2, box3.y + box3.height * 0.85, { steps: 6 });
        await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2, { steps: 6 });
        await page.mouse.up();
        await expect(page.locator('.world-info-drag-ghost')).toHaveCount(0);
        await expect(page.locator('.world-info-drop-indicator')).toHaveCount(0);
        expect(await readEditorComments(page), 'dropping back onto original slot must keep order').toEqual(initialOrder);
    });

    test('dragging onto another entry reorders and persists, while Escape cancels without closing drawer', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openBookInEditor(page, BOOK_NAME);
        await switchToCustomSort(page);

        const initialOrder = ORDER_ENTRIES.map(e => e.comment);
        expect(await readEditorComments(page)).toEqual(initialOrder);

        // Start dragging beacon-2 toward beacon-0, then cancel with Escape.
        const handle2 = page.locator('#world_popup_entries_list .world_entry .drag-handle').nth(2);
        const row0 = page.locator('#world_popup_entries_list .world_entry').nth(0);
        await handle2.scrollIntoViewIfNeeded();
        const box2 = await handle2.boundingBox();
        const box0 = await row0.boundingBox();
        expect(box2 && box0).toBeTruthy();

        await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
        await page.mouse.down();
        await page.mouse.move(box2.x + box2.width / 2, box0.y + 4, { steps: 6 });
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(page.locator('.world-info-drag-ghost')).toHaveCount(0);
        await expect(page.locator('.world-info-drop-indicator')).toHaveCount(0);

        expect(await readEditorComments(page), 'Escape during drag must preserve original order').toEqual(initialOrder);
        await expect(page.locator('#WorldInfo')).toHaveClass(/\bopenDrawer\b/);
        await expect(page.locator('#world_popup_entries_list')).toBeVisible();

        // Drag beacon-1 down past beacon-2's lower half (mid-viewport, away from edge auto-scroll).
        const handle1 = page.locator('#world_popup_entries_list .world_entry .drag-handle').nth(1);
        const row2 = page.locator('#world_popup_entries_list .world_entry').nth(2);
        await handle1.scrollIntoViewIfNeeded();
        const box1 = await handle1.boundingBox();
        const box2Target = await row2.boundingBox();
        expect(box1 && box2Target).toBeTruthy();

        await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2);
        await page.mouse.down();
        await page.mouse.move(box1.x + box1.width / 2, box2Target.y + box2Target.height * 0.85, { steps: 6 });
        await page.mouse.up();

        const expectedAfterDown = [
            'beacon-0',
            'beacon-2',
            'beacon-1',
            'beacon-3',
            'beacon-4',
            'beacon-5',
            'beacon-6',
            'beacon-7',
        ];
        expect(await readEditorComments(page)).toEqual(expectedAfterDown);

        // Wait for persisted displayIndex on disk.
        await expect.poll(() => {
            const saved = readBookFromDisk(server.dataRoot, BOOK_NAME);
            return Object.values(saved.entries)
                .sort((a, b) => a.displayIndex - b.displayIndex)
                .map(e => e.comment);
        }, { timeout: 10_000 }).toEqual(expectedAfterDown);

        // Drag beacon-1 back up above beacon-0's upper half.
        const movedHandle = page.locator('#world_popup_entries_list .world_entry .drag-handle').nth(2);
        const firstRow = page.locator('#world_popup_entries_list .world_entry').nth(0);
        await movedHandle.scrollIntoViewIfNeeded();
        const movedBox = await movedHandle.boundingBox();
        const firstBox = await firstRow.boundingBox();
        expect(movedBox && firstBox).toBeTruthy();

        await page.mouse.move(movedBox.x + movedBox.width / 2, movedBox.y + movedBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(movedBox.x + movedBox.width / 2, firstBox.y + firstBox.height * 0.15, { steps: 6 });
        await page.mouse.up();

        const expectedAfterUp = [
            'beacon-1',
            'beacon-0',
            'beacon-2',
            'beacon-3',
            'beacon-4',
            'beacon-5',
            'beacon-6',
            'beacon-7',
        ];
        expect(await readEditorComments(page)).toEqual(expectedAfterUp);

        await expect.poll(() => {
            const saved = readBookFromDisk(server.dataRoot, BOOK_NAME);
            return Object.values(saved.entries)
                .sort((a, b) => a.displayIndex - b.displayIndex)
                .map(e => e.comment);
        }, { timeout: 10_000 }).toEqual(expectedAfterUp);
    });
});
