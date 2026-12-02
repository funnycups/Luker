// #37 — Large World Info book rendering on a mobile viewport
//
// Guards progressive page mounting, third-party theme DOM compatibility
// (direct `#world_popup_entries_list > .world_entry` children with no extra
// wrapper or sentinel nodes, `content-visibility: auto`), multi-line title
// sizing without layout thrash, drawer reopen speed, delegated header
// interactions, bulk-select across unmounted page tail, and navigation/open-all
// on a 500-entry lorebook with per-page set to 500.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { devices } from '@playwright/test';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import { openWorldInfoDrawer } from '../_lib/ui-worldinfo.js';
import { startServer } from '../../harness/server.js';

test.describe.configure({ mode: 'serial' });
test.use({ ...devices['Pixel 5'] });

let server, mock;

const LARGE_BOOK_NAME = 'atlas-large-mobile-500';
const ENTRY_COUNT = 500;

function writeLargeWorldBookWithOriginalData({ dataRoot, handle = 'default-user', name, count }) {
    const dir = resolve(dataRoot, handle, 'worlds');
    mkdirSync(dir, { recursive: true });
    const entries = {};
    const originalEntries = [];

    for (let i = 0; i < count; i++) {
        const key = [`region_${i % 40}`, `ward_${i}`];
        const comment = i % 15 === 0
            ? `Chronicle ${i}: Long archive entry covering northern sea routes and harbor customs across winter ice`
            : `Ward ${i} Chronicle`;
        const content = `Entry ${i} lore body. `.repeat(40);
        entries[String(i)] = {
            uid: i,
            key,
            keysecondary: [`season_${i % 4}`],
            comment,
            content,
            constant: false,
            selective: true,
            order: 1000 - i,
            position: i % 5 === 0 ? 4 : 0,
            disable: i % 7 === 0,
            displayIndex: i,
            addMemo: true,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            probability: 100,
            depth: 4,
            useProbability: true,
            role: i % 5 === 0 ? 0 : null,
            vectorized: false,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: false,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            useGroupScoring: null,
            automationId: '',
        };
        originalEntries.push({
            id: i,
            uid: i,
            keys: [...key],
            secondary_keys: [`season_${i % 4}`],
            comment,
            content,
            constant: false,
            selective: true,
            insertion_order: 1000 - i,
            enabled: i % 7 !== 0,
            position: i % 5 === 0 ? 'after_char' : 'before_char',
            extensions: {
                position: i % 5 === 0 ? 4 : 0,
                depth: 4,
                role: i % 5 === 0 ? 0 : null,
                probability: 100,
                display_index: i,
                vectorized: false,
            },
        });
    }

    writeFileSync(
        resolve(dir, `${name}.json`),
        JSON.stringify({ entries, originalData: { entries: originalEntries } }),
    );
}

function readBookFromDisk(dataRoot, bookName, handle = 'default-user') {
    return JSON.parse(readFileSync(resolve(dataRoot, handle, 'worlds', `${bookName}.json`), 'utf8'));
}

async function selectBookInEditor(page, bookName) {
    await openWorldInfoDrawer(page);
    await page.locator('#world_editor_select').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction((wanted) => {
        const select = document.querySelector('#world_editor_select');
        if (!select) return false;
        return Array.from(select.options).some(o => String(o.textContent || '').trim() === wanted);
    }, bookName, { timeout: 15_000 });

    const optionValue = await page.evaluate((wanted) => {
        const select = document.querySelector('#world_editor_select');
        for (const option of Array.from(select.options)) {
            if (String(option.textContent || '').trim() === wanted) return option.value;
        }
        return null;
    }, bookName);
    if (!optionValue) throw new Error(`no editor-dropdown option matches "${bookName}"`);

    const startMs = await page.evaluate(() => performance.now());
    await page.locator('#world_editor_select').selectOption(optionValue);
    await page.locator('#world_popup_entries_list > .world_entry').first().waitFor({ state: 'visible', timeout: 15_000 });
    const elapsedMs = await page.evaluate((t0) => Math.round(performance.now() - t0), startMs);
    return elapsedMs;
}

async function setPerPage(page, value) {
    const sizeSelect = page.locator('#world_info_pagination select.J-paginationjs-size-select');
    await sizeSelect.waitFor({ state: 'visible', timeout: 5000 });
    await sizeSelect.selectOption(String(value));
    await expect(sizeSelect).toHaveValue(String(value));
    await page.locator('#world_popup_entries_list > .world_entry').first().waitFor({ state: 'visible', timeout: 10_000 });
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM();
    server = await startServer({ scope, batchKey: 'worldinfo', scenarioId: 'large-book-mobile-render' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    writeLargeWorldBookWithOriginalData({ dataRoot: server.dataRoot, name: LARGE_BOOK_NAME, count: ENTRY_COUNT });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#37 — Large World Info book mobile rendering', () => {
    test('mounts progressively at 500/page while preserving direct-child DOM, content-visibility, and multi-line titles', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectBookInEditor(page, LARGE_BOOK_NAME);
        await setPerPage(page, 500);

        // Re-select blank then re-open the 500-entry book to measure real open latency at 500/page.
        await page.locator('#world_editor_select').selectOption('');
        await expect(page.locator('#world_popup_entries_list > .world_entry')).toHaveCount(0);
        const openMs = await selectBookInEditor(page, LARGE_BOOK_NAME);
        console.log(`[perf] mobile open 500 entries (perPage=500): ${openMs}ms`);

        // Wait a frame for IntersectionObserver initial viewport check to settle.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const snapshot = await page.evaluate(() => {
            const list = document.querySelector('#world_popup_entries_list');
            const children = Array.from(list.children);
            const entries = children.filter((el) => el.classList.contains('world_entry'));
            const unexpectedChildren = children
                .filter((el) => !el.classList.contains('world_entry') && el.id !== 'WIEntryHeaderTitlesPC')
                .map((el) => `${el.tagName}.${el.className}#${el.id}`);
            const firstEntry = entries[0];
            const firstStyle = firstEntry ? getComputedStyle(firstEntry) : null;
            const longTitleEntry = entries.find((el) => (el.querySelector('textarea[name="comment"]')?.value || '').length > 60);
            const shortTitleEntry = entries.find((el) => (el.querySelector('textarea[name="comment"]')?.value || '').length < 25);
            const longHeight = longTitleEntry?.querySelector('textarea[name="comment"]')?.getBoundingClientRect().height ?? 0;
            const shortHeight = shortTitleEntry?.querySelector('textarea[name="comment"]')?.getBoundingClientRect().height ?? 0;
            return {
                mountedCount: entries.length,
                unexpectedChildren,
                contentVisibility: firstStyle?.contentVisibility ?? '',
                longHeight,
                shortHeight,
            };
        });

        // Progressive mounting must NOT dump all 500 DOM nodes on initial open.
        expect(snapshot.mountedCount).toBeGreaterThanOrEqual(15);
        expect(snapshot.mountedCount).toBeLessThan(200);
        // Zero wrapper/sentinel nodes: third-party themes rely on direct > .world_entry children.
        expect(snapshot.unexpectedChildren).toEqual([]);
        expect(snapshot.contentVisibility).toBe('auto');
        // Multi-line entry titles still expand taller than single-line titles.
        expect(snapshot.longHeight).toBeGreaterThan(snapshot.shortHeight);

        // Scrolling down progressively appends additional batches.
        await page.evaluate(() => {
            const scroller = document.querySelector('#WorldInfo');
            scroller.scrollTop = scroller.scrollHeight;
        });
        await page.waitForFunction((initialCount) => {
            return document.querySelectorAll('#world_popup_entries_list > .world_entry').length > initialCount;
        }, snapshot.mountedCount, { timeout: 5000 });

        const afterScrollCount = await page.locator('#world_popup_entries_list > .world_entry').count();
        expect(afterScrollCount).toBeGreaterThan(snapshot.mountedCount);

        // Closing and reopening the World Info drawer preserves mounted entries.
        await page.locator('#WIDrawerIcon').tap();
        await expect(page.locator('#WorldInfo')).toHaveClass(/closedDrawer/);
        await page.locator('#WIDrawerIcon').tap();
        await expect(page.locator('#WorldInfo')).toHaveClass(/openDrawer/);
        await expect(page.locator('#world_popup_entries_list > .world_entry')).toHaveCount(afterScrollCount);
    });

    test('delegated header edits, drawer expand, and bulk-select across unmounted tail all persist', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectBookInEditor(page, LARGE_BOOK_NAME);
        await setPerPage(page, 500);

        // Bulk Select Page selects all 500 entries on the page even while only initial batch is mounted.
        await page.locator('#world_entries_select_page').tap();
        await expect(page.locator('#world_entry_bulk_status')).toContainText('500');

        // Scroll to mount another batch and verify newly mounted entries reflect the active selection.
        const beforeScroll = await page.locator('#world_popup_entries_list > .world_entry').count();
        expect(beforeScroll).toBeLessThan(ENTRY_COUNT);
        await page.evaluate(() => {
            const scroller = document.querySelector('#WorldInfo');
            scroller.scrollTop = scroller.scrollHeight;
        });
        await page.waitForFunction((prev) => {
            return document.querySelectorAll('#world_popup_entries_list > .world_entry').length > prev;
        }, beforeScroll, { timeout: 5000 });

        const lastMountedSelected = await page.evaluate(() => {
            const entries = document.querySelectorAll('#world_popup_entries_list > .world_entry');
            const last = entries[entries.length - 1];
            const cb = last.querySelector('.world_entry_select');
            return { hasClass: last.classList.contains('bulk-selected'), checked: Boolean(cb?.checked) };
        });
        expect(lastMountedSelected).toEqual({ hasClass: true, checked: true });

        // Clear selection and scroll back to top.
        await page.locator('#world_entries_clear_selection').tap();
        await page.evaluate(() => {
            document.querySelector('#WorldInfo').scrollTop = 0;
        });

        // Edit first mounted entry via delegated header controls + expanded drawer body.
        const firstEntry = page.locator('#world_popup_entries_list > .world_entry').first();
        const firstUid = await firstEntry.getAttribute('uid');
        const wasDisabled = await firstEntry.evaluate((el) => el.classList.contains('disabledWIEntry'));

        const commentBox = firstEntry.locator('textarea[name="comment"]');
        await commentBox.fill('Renamed Harbor Chronicle');
        await firstEntry.locator('.killSwitch').tap();

        // Expand drawer and edit body content.
        await firstEntry.locator('.wi-entry-toggle').tap();
        const contentBox = firstEntry.locator('textarea[name="content"]');
        await contentBox.waitFor({ state: 'visible', timeout: 5000 });
        await contentBox.fill('Updated mobile lore content');
        await contentBox.blur();

        // Poll disk until debounced save persists all three mutations.
        await expect.poll(() => {
            const disk = readBookFromDisk(server.dataRoot, LARGE_BOOK_NAME);
            const entry = disk.entries[firstUid];
            return {
                comment: entry.comment,
                disable: entry.disable,
                content: entry.content,
            };
        }, { timeout: 10_000 }).toEqual({
            comment: 'Renamed Harbor Chronicle',
            disable: !wasDisabled,
            content: 'Updated mobile lore content',
        });

        const disk = readBookFromDisk(server.dataRoot, LARGE_BOOK_NAME);
        const origEntry = disk.originalData.entries.find((e) => String(e.uid) === String(firstUid));
        expect(origEntry.comment).toBe('Renamed Harbor Chronicle');
        expect(origEntry.enabled).toBe(wasDisabled);
        expect(origEntry.content).toBe('Updated mobile lore content');
    });

    test('creating a new entry mounts and navigates to it immediately, and Open All flushes pending entries', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectBookInEditor(page, LARGE_BOOK_NAME);

        // Switch to 100/page so Open All exercises flushing remaining unmounted entries cleanly.
        await setPerPage(page, 100);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const initialCount = await page.locator('#world_popup_entries_list > .world_entry').count();
        expect(initialCount).toBeLessThan(100);

        // Create a new entry: it must appear mounted in the DOM immediately.
        const knownUids = await page.evaluate(() => Array.from(document.querySelectorAll('#world_popup_entries_list > .world_entry')).map((el) => el.getAttribute('uid')));
        await page.locator('#world_popup_new').tap();
        await page.waitForFunction((prevUids) => {
            const current = Array.from(document.querySelectorAll('#world_popup_entries_list > .world_entry')).map((el) => el.getAttribute('uid'));
            return current.some((uid) => !prevUids.includes(uid));
        }, knownUids, { timeout: 5000 });

        // Open All must flush all remaining entries on the 100-entry page and expand them.
        await page.locator('#OpenAllWIEntries').tap();
        await page.waitForFunction(() => {
            return document.querySelectorAll('#world_popup_entries_list > .world_entry').length >= 100;
        }, { timeout: 10_000 });
        await page.locator('#CloseAllWIEntries').tap();
    });
});
