// LAN Sync SQLite per-record/disk-backed categories, automatic triggers, concurrency, and dirty-category propagation.

import { test, expect } from '../../harness/playwright.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sanitize from 'sanitize-filename';

import { startServer } from '../../harness/server.js';
import { startHttpFixture } from '../../sync/_lib/network-fixtures.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { normalizeDeviceLabel } from '../../../src/sync/device-label.js';
import { SIDECAR_INFIX } from '../../../src/storage/engines/sidecar-naming.js';
import { read as readPngCard, write as writePngCard } from '../../../src/character-card-parser.js';
import {
    awaitMainUI,
    closeTopDrawer,
    openExtensionsDrawer,
    openInlineDrawer,
    openOptionsAndClick,
    openTopDrawer,
    openUserSettingsDrawer,
    openUserSettingsDisclosure,
    reloadAndAwait,
    selectCharacterByName,
    selectUserSettingsCategory,
} from '../_lib/page.js';
import {
    addWorldEntry,
    createWorldBook,
    deleteSelectedWorldBook,
    importWorldDocument,
    selectWorldBook,
} from '../_lib/ui-worldinfo.js';
import { importCharacterFile, openCharacterList } from '../_lib/ui-character.js';
import { closeWorkbench, openOrchWorkspace } from '../_lib/ui-workbench.js';
import { openPersonaPanel } from '../_lib/ui-persona-preset.js';
import { writeCharacterPng } from '../groups/_helpers.js';
import { closeAdminPanel, fetchStorageStatus, migrateViaAdminUI } from '../_lib/storage-ui.js';
import {
    acceptPairingLink,
    applyConflictChoices,
    backendCard,
    backendIdOf,
    categoryStep,
    chooseConflictVersion,
    clickSyncNow,
    closeAllPopups,
    closeSyncPopup,
    conflictChoiceShowing,
    generatePairingLink,
    listPopupConflicts,
    listPopupNotices,
    openChatByName,
    openLanSyncPanel,
    readUserFile,
    recordDirtyWrites,
    setSyncSchedule,
    shadowMain,
    userRootOf,
    waitForBackgroundSync,
    waitForSyncPopup,
} from '../_lib/sync.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const SAMPLE_PNG = path.join(REPO_ROOT, 'default/content/default_Seraphina.png');

const listed = (server, rel) => {
    const dir = path.join(userRootOf(server), ...rel.split('/'));
    return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String) : [];
};
const exists = (server, rel) => fs.existsSync(path.join(userRootOf(server), ...rel.split('/')));
const bytesOf = (server, rel) => (exists(server, rel) ? fs.readFileSync(path.join(userRootOf(server), ...rel.split('/'))) : Buffer.alloc(0));
const readJson = (server, rel) => JSON.parse(readUserFile(server, rel) ?? 'null');

// ---------------------------------------------------------------------------
// 1. SQLite-mode LAN Sync (per-record chat fork & disk-backed categories)
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — SQLite per-record and disk-backed categories', () => {
    test('the same chat edited on both sqlite devices keeps both versions, the other one as a branch chat', async ({ browser, resources }) => {
        const CARD_NAME = 'default_Seraphina';
        const CHAT_FILE = '2026-06-25 diverged conflict';
        const DEVICE_LABEL = normalizeDeviceLabel(os.hostname());
        const BRANCH_LABEL = sanitize(DEVICE_LABEL).replaceAll(SIDECAR_INFIX, ' ').trim();
        const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        const A_CHAT_BODY = [
            { name: 'Captain', is_user: true, send_date: '2026-06-25', mes: 'Seraphina, the salt-mark drifters are sighting fires three coves north. What do the charts say about the tide window before dawn?' },
            { name: 'Seraphina', is_user: false, send_date: '2026-06-25', mes: '*She unrolls the brittle reef chart with one hand, weighting the corner with her brass spyglass.* "Three hours, no more. The slow swallow runs after that and no skiff crosses the gull rocks until next moon."' },
        ];
        const B_CHAT_BODY = [
            { name: 'Captain', is_user: true, send_date: '2026-06-25', mes: 'Seraphina, the lantern on the north breaker has gone dark. Should we signal the relief crew or wait out the tide?' },
            { name: 'Seraphina', is_user: false, send_date: '2026-06-25', mes: '*Her jaw tightens; she lays a finger across the chart\'s margin.* "Wait. A dark lantern is a message, not an accident. Light our own and they will read us before we read them."' },
        ];

        const listChatNames = async (page) => {
            const chats = await page.evaluate(async avatar => (await fetch('/api/characters/chats', {
                method: 'POST',
                headers: window.Luker.getContext().getRequestHeaders(),
                body: JSON.stringify({ avatar_url: avatar, simple: true }),
            })).json(), `${CARD_NAME}.png`);
            return Object.values(chats).map(c => c.file_name.replace(/\.jsonl$/, ''));
        };

        const saveDivergedChat = async (page, body) => {
            await selectCharacterByName(page, 'Seraphina');
            const seedChat = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            await openOptionsAndClick(page, 'option_select_chat');
            const imported = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chats/import' && response.request().method() === 'POST');
            const chooser = page.waitForEvent('filechooser');
            await page.locator('#chat_import_button').click();
            await (await chooser).setFiles({
                name: `${CHAT_FILE}.jsonl`,
                mimeType: 'application/json',
                buffer: Buffer.from([
                    { user_name: 'Captain', character_name: 'Seraphina', create_date: '2026-06-25 12:00:00', chat_metadata: {} },
                    ...body,
                ].map(value => JSON.stringify(value)).join('\n')),
            });
            const response = await imported;
            expect(response.ok()).toBe(true);
            const result = await response.json();
            expect(result.fileNames).toHaveLength(1);
            const originalName = result.fileNames[0].replace(/\.jsonl$/, '');
            const row = page.locator('.select_chat_block_wrapper').filter({ has: page.locator('.select_chat_block_filename', { hasText: originalName }) });
            await row.locator('.renameChatButton').click();
            const popup = page.locator('dialog.popup[open]').last();
            await popup.locator('.popup-input').fill(CHAT_FILE);
            const renamed = page.waitForResponse(res => new URL(res.url()).pathname === '/api/chats/rename-atomic' && res.request().method() === 'POST');
            await popup.locator('.popup-button-ok').click();
            expect((await renamed).ok()).toBe(true);
            await popup.waitFor({ state: 'detached' });
            await expect(page.locator('.select_chat_block_filename', { hasText: CHAT_FILE })).toHaveCount(1);
            const seedRow = page.locator('.select_chat_block_wrapper').filter({ has: page.locator('.select_chat_block_filename', { hasText: seedChat }) });
            await seedRow.locator('.PastChat_cross').click();
            const confirm = page.locator('dialog.popup[open]').last();
            const deleted = page.waitForResponse(res => new URL(res.url()).pathname === '/api/chats/delete-atomic' && res.request().method() === 'POST');
            await confirm.locator('.popup-button-ok').click();
            expect((await deleted).ok()).toBe(true);
            await expect(page.locator('#select_chat_popup')).toBeVisible();
            await expect(seedRow).toHaveCount(0);
            await page.locator('#select_chat_cross').click();
        };

        const fetchChat = (page, fileName) => page.evaluate(async ({ cardName, name }) => {
            const res = await fetch('/api/chats/get', {
                method: 'POST',
                headers: window.Luker.getContext().getRequestHeaders(),
                body: JSON.stringify({ avatar_url: `${cardName}.png`, file_name: name }),
            });
            if (!res.ok) throw new Error(`/api/chats/get failed: ${res.status} ${await res.text()}`);
            return res.json();
        }, { cardName: CARD_NAME, name: fileName });

        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'sqlite-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'sqlite-B' });

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();

            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await migrateViaAdminUI(pageA, 'sqlite');
            expect((await fetchStorageStatus(pageA)).currentMode).toBe('sqlite');
            await closeAdminPanel(pageA);

            await migrateViaAdminUI(pageB, 'sqlite');
            expect((await fetchStorageStatus(pageB)).currentMode).toBe('sqlite');
            await closeAdminPanel(pageB);

            await saveDivergedChat(pageA, A_CHAT_BODY);
            await saveDivergedChat(pageB, B_CHAT_BODY);

            expect((await fetchChat(pageA, CHAT_FILE))[1].mes).toBe(A_CHAT_BODY[0].mes);
            expect((await fetchChat(pageB, CHAT_FILE))[1].mes).toBe(B_CHAT_BODY[0].mes);

            const pairedSince = Date.now();
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['chats'] });

            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['chats'], localLabel: 'A device' })).toBe('success');

            expect(DEVICE_LABEL, 'a localhost host name makes the label fall back to the user name').not.toMatch(/^localhost(\.|$)/i);
            await waitForSyncPopup(pageB);
            const notices = await listPopupNotices(pageB);
            expect(notices).toHaveLength(1);
            const [notice] = notices;
            const branchPattern = new RegExp(`^chats/${escapeRegex(CARD_NAME)}/(${escapeRegex(CHAT_FILE)} - Sync conflict ${escapeRegex(BRANCH_LABEL)} \\d{4}-\\d{2}-\\d{2} \\d{2}\\.\\d{2})\\.jsonl$`);
            expect(notice.path).toMatch(branchPattern);
            const branchName = branchPattern.exec(notice.path)[1];
            await closeSyncPopup(pageB);

            expect(await listChatNames(pageB)).toEqual(expect.arrayContaining([CHAT_FILE, branchName]));

            const bodies = [(await fetchChat(pageB, CHAT_FILE))[1].mes, (await fetchChat(pageB, branchName))[1].mes];
            expect(bodies.sort()).toEqual([A_CHAT_BODY[0].mes, B_CHAT_BODY[0].mes].sort());

            await waitForBackgroundSync(pageA, { since: pairedSince });
            expect(await listChatNames(pageA)).toEqual(expect.arrayContaining([CHAT_FILE, branchName]));
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('characters and worlds both move across a sqlite pair; deleted character and world propagate on the next sync', async ({ browser, resources }) => {
        test.setTimeout(300_000);
        const A_CHAR = 'alpha-character.png';
        const A_WORLD = 'alpha-world';
        const listDir = dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

        const fetchWorld = (page, name) => page.evaluate(async ({ worldName }) => {
            const csrfResp = await fetch('/csrf-token', { credentials: 'same-origin' });
            const { token } = await csrfResp.json();
            const res = await fetch('/api/worldinfo/get', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
                body: JSON.stringify({ name: worldName }),
            });
            if (!res.ok) throw new Error(`/api/worldinfo/get failed: ${res.status}`);
            return res.json();
        }, { worldName: name });

        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'sqlite-chars-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'sqlite-chars-B' });
        markOnboarded({ dataRoot: A.dataRoot });
        markOnboarded({ dataRoot: B.dataRoot });

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();

            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await migrateViaAdminUI(pageA, 'sqlite');
            expect((await fetchStorageStatus(pageA)).currentMode).toBe('sqlite');
            await closeAdminPanel(pageA);

            await migrateViaAdminUI(pageB, 'sqlite');
            expect((await fetchStorageStatus(pageB)).currentMode).toBe('sqlite');
            await closeAdminPanel(pageB);

            const aChars = path.join(A.dataRoot, 'default-user', 'characters');
            const bChars = path.join(B.dataRoot, 'default-user', 'characters');

            fs.mkdirSync(aChars, { recursive: true });
            fs.writeFileSync(path.join(aChars, A_CHAR), Buffer.from('fake-png-alpha'));
            await importWorldDocument(pageA, A_WORLD, {
                entries: {
                    '0': {
                        uid: 0,
                        key: [A_WORLD],
                        keysecondary: [],
                        comment: A_WORLD,
                        content: `${A_WORLD} body`,
                        constant: true,
                        selective: true,
                        order: 100,
                        position: 0,
                        disable: false,
                        displayIndex: 0,
                        probability: 100,
                    },
                },
            });

            const pairedSince = Date.now();
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds', 'characters'] });

            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds', 'characters'], localLabel: 'A device' })).toBe('success');

            await expect.poll(() => listDir(bChars), { timeout: 15_000 }).toContain(A_CHAR);
            expect(listDir(aChars)).toContain(A_CHAR);
            await expect.poll(async () => (await fetchWorld(pageB, A_WORLD))?.entries?.['0']?.comment ?? null, { timeout: 15_000 }).toBe(A_WORLD);
            expect((await fetchWorld(pageA, A_WORLD))?.entries?.['0']?.comment).toBe(A_WORLD);

            const sameMain = async () => await shadowMain(A, backendIdOf(A)) === await shadowMain(B, backendIdOf(B));

            await waitForBackgroundSync(pageA, { since: pairedSince });
            expect(listDir(aChars)).toContain(A_CHAR);

            fs.unlinkSync(path.join(aChars, A_CHAR));
            expect(await clickSyncNow(pageB, 'A device')).toBe('success');
            await expect.poll(() => listDir(bChars), { timeout: 30_000 }).not.toContain(A_CHAR);
            await expect.poll(sameMain, { timeout: 30_000 }).toBe(true);
            expect(listDir(aChars)).not.toContain(A_CHAR);

            await closeAllPopups(pageA);
            await selectWorldBook(pageA, A_WORLD);
            await deleteSelectedWorldBook(pageA);
            expect(await clickSyncNow(pageB, 'A device')).toBe('success');
            await expect.poll(async () => (await fetchWorld(pageB, A_WORLD))?.entries?.['0']?.comment ?? null, { timeout: 30_000 }).toBe(null);
            await expect.poll(sameMain, { timeout: 30_000 }).toBe(true);
            expect((await fetchWorld(pageA, A_WORLD))?.entries?.['0']?.comment ?? null).toBe(null);
            expect(listDir(aChars)).not.toContain(A_CHAR);
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Automatic triggers (idle, poll, and disjoint notify merge)
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — automatic triggers', () => {
    let A;
    let B;
    let contexts = [];

    async function setupAutoPair(browser, resources, testInfo, { idleA, pollA, idleB, pollB }) {
        A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `auto-${testInfo.testId}-A` });
        B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `auto-${testInfo.testId}-B` });
        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        contexts = [ctxA, ctxB];
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        await awaitMainUI(pageA, A.baseURL);
        await awaitMainUI(pageB, B.baseURL);
        const pairedSince = Date.now();
        await openLanSyncPanel(pageA);
        const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
        await openLanSyncPanel(pageB);
        expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');
        await setSyncSchedule(pageB, { idleSeconds: idleB, pollSeconds: pollB });
        await closeAllPopups(pageA);
        await openLanSyncPanel(pageA);
        await setSyncSchedule(pageA, { idleSeconds: idleA, pollSeconds: pollA });
        await closeAllPopups(pageA);
        await closeAllPopups(pageB);
        await waitForBackgroundSync(pageA, { since: pairedSince });
        await waitForBackgroundSync(pageB, { since: pairedSince });
        return { pageA, pageB };
    }

    test.afterEach(async () => {
        for (const ctx of contexts) await ctx.close();
        contexts = [];
    });

    test('an edit on A arrives on B with no clicks after the idle delay', async ({ browser, resources }, testInfo) => {
        const { pageA } = await setupAutoPair(browser, resources, testInfo, { idleA: 2, pollA: 3600, idleB: 3600, pollB: 3600 });
        await createWorldBook(pageA, 'Glade Ward');
        await expect.poll(() => readUserFile(B, 'worlds/Glade Ward.json') !== null, { timeout: 60_000 }).toBe(true);
    });

    test('a change on A appears on B after B polls', async ({ browser, resources }, testInfo) => {
        const { pageA } = await setupAutoPair(browser, resources, testInfo, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3 });
        await createWorldBook(pageA, 'Moonwell Notes');
        await expect.poll(() => readUserFile(B, 'worlds/Moonwell Notes.json') !== null, { timeout: 60_000 }).toBe(true);
    });

    test('disjoint edits on both devices merge cleanly', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupAutoPair(browser, resources, testInfo, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600 });
        await createWorldBook(pageA, 'Thornwatch');
        await createWorldBook(pageB, 'Rivermouth');
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('success');
        expect(readUserFile(B, 'worlds/Thornwatch.json')).not.toBeNull();
        await expect.poll(() => readUserFile(A, 'worlds/Rivermouth.json') !== null, { timeout: 30_000 }).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// 3. Concurrency
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — concurrency', () => {
    test.describe.configure({ timeout: 240_000 });

    let A;
    let B;
    let contexts = [];

    async function pairedPages(browser, { idleA, pollA, idleB, pollB, baseOverrideA = null }) {
        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        contexts = [ctxA, ctxB];
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        await awaitMainUI(pageA, A.baseURL);
        await awaitMainUI(pageB, B.baseURL);
        const pairedSince = Date.now();
        await openLanSyncPanel(pageA);
        let link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
        if (baseOverrideA) {
            const parsed = new URL(link);
            parsed.searchParams.set('base', baseOverrideA);
            parsed.searchParams.delete('alt');
            link = parsed.toString();
        }
        await openLanSyncPanel(pageB);
        expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');
        await setSyncSchedule(pageB, { idleSeconds: idleB, pollSeconds: pollB });
        await closeAllPopups(pageA);
        await openLanSyncPanel(pageA);
        await setSyncSchedule(pageA, { idleSeconds: idleA, pollSeconds: pollA });
        await closeAllPopups(pageA);
        await closeAllPopups(pageB);
        await waitForBackgroundSync(pageA, { since: pairedSince });
        await waitForBackgroundSync(pageB, { since: pairedSince });
        return { pageA, pageB };
    }

    async function startPair(resources, testInfo) {
        A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `conc-${testInfo.testId}-A` });
        B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `conc-${testInfo.testId}-B` });
    }

    const worldSave = text => request => ['/api/worldinfo/edit', '/api/worldinfo/patch'].includes(new URL(request.url()).pathname) && (request.postData() ?? '').includes(text);
    const worldSaved = text => response => worldSave(text)(response.request());

    test.afterEach(async () => {
        for (const ctx of contexts) await ctx.close();
        contexts = [];
    });

    test('both devices pushing at once converge', async ({ browser, resources }, testInfo) => {
        await startPair(resources, testInfo);
        const { pageA, pageB } = await pairedPages(browser, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600 });
        await createWorldBook(pageA, 'North Gate');
        await createWorldBook(pageB, 'South Gate');
        await openLanSyncPanel(pageA);
        await openLanSyncPanel(pageB);
        const [ra, rb] = await Promise.all([clickSyncNow(pageA, 'B device'), clickSyncNow(pageB, 'A device')]);
        expect([ra, rb]).toEqual(['success', 'success']);
        await expect.poll(() => [readUserFile(A, 'worlds/South Gate.json') !== null, readUserFile(B, 'worlds/North Gate.json') !== null], { timeout: 60_000 }).toEqual([true, true]);
    });

    test('an edit made while the network step runs is kept and synced by the follow-up run', async ({ browser, resources }, testInfo) => {
        await startPair(resources, testInfo);
        let holdNextObjectFetch = false;
        let markFetchReached;
        let releaseFetch;
        const fetchReached = new Promise(resolve => { markFetchReached = resolve; });
        const fetchReleased = new Promise(resolve => { releaseFetch = resolve; });
        const proxyToA = await startHttpFixture(async (req, res) => {
            if (holdNextObjectFetch && req.method === 'GET' && req.url.startsWith('/api/sync/v1/session/object/')) {
                holdNextObjectFetch = false;
                markFetchReached();
                await fetchReleased;
            }
            const upstream = http.request(`${A.baseURL}${req.url}`, { method: req.method, headers: req.headers }, response => {
                res.writeHead(response.statusCode, response.headers);
                response.pipe(res);
            });
            upstream.on('error', error => res.destroy(error));
            req.pipe(upstream);
        });
        try {
            const { pageA, pageB } = await pairedPages(browser, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600, baseOverrideA: proxyToA.url });
            await createWorldBook(pageA, 'Ash Road');
            const firstSince = Date.now();
            await openLanSyncPanel(pageA);
            expect(await clickSyncNow(pageA, 'B device')).toBe('success');
            await expect.poll(() => readUserFile(B, 'worlds/Ash Road.json') !== null, { timeout: 60_000 }).toBe(true);
            await waitForBackgroundSync(pageB, { since: firstSince });
            await closeAllPopups(pageA);
            await selectWorldBook(pageA, 'Ash Road');
            const savedOnA = pageA.waitForResponse(worldSaved('Carts pass'));
            await addWorldEntry(pageA, { key: 'carts', content: 'Carts pass the Ash Road at dawn.' });
            expect((await savedOnA).status()).toBe(200);
            await reloadAndAwait(pageB, B.baseURL);
            await openLanSyncPanel(pageB);
            holdNextObjectFetch = true;
            await backendCard(pageB, 'A device').locator('[data-act="sync-now"]').click();
            await fetchReached;
            await closeAllPopups(pageB);
            await selectWorldBook(pageB, 'Ash Road');
            const savedOnB = pageB.waitForResponse(worldSaved('burns blue'));
            await addWorldEntry(pageB, { key: 'lantern', content: 'The lantern at Ash Road burns blue.' });
            expect((await savedOnB).status()).toBe(200);
            releaseFetch();
            await reloadAndAwait(pageB, B.baseURL);
            await waitForSyncPopup(pageB);
            expect(await listPopupConflicts(pageB)).toEqual([{ path: 'worlds/Ash Road.json', stale: false }]);
            expect(await conflictChoiceShowing(pageB, 'worlds/Ash Road.json', 'Carts pass')).not.toBe(await conflictChoiceShowing(pageB, 'worlds/Ash Road.json', 'burns blue'));
            await chooseConflictVersion(pageB, 'worlds/Ash Road.json', await conflictChoiceShowing(pageB, 'worlds/Ash Road.json', 'burns blue'));
            expect(await applyConflictChoices(pageB)).toBe('success');
            expect(readUserFile(B, 'worlds/Ash Road.json')).toContain('burns blue');
            await expect.poll(() => readUserFile(A, 'worlds/Ash Road.json') ?? '', { timeout: 60_000 }).toContain('burns blue');
        } finally {
            releaseFetch?.();
            await proxyToA.close();
        }
    });

    test('a save during an active sync completes instead of failing', async ({ browser, resources }, testInfo) => {
        await startPair(resources, testInfo);
        let holdNextManifest = false;
        let markManifestReached;
        let releaseManifest;
        const manifestReached = new Promise(resolve => { markManifestReached = resolve; });
        const manifestReleased = new Promise(resolve => { releaseManifest = resolve; });
        const proxyToA = await startHttpFixture(async (req, res) => {
            if (holdNextManifest && req.method === 'GET' && req.url === '/api/sync/v1/session/manifest') {
                holdNextManifest = false;
                markManifestReached();
                await manifestReleased;
            }
            const upstream = http.request(`${A.baseURL}${req.url}`, { method: req.method, headers: req.headers }, response => {
                res.writeHead(response.statusCode, response.headers);
                response.pipe(res);
            });
            upstream.on('error', error => res.destroy(error));
            req.pipe(upstream);
        });
        try {
            const { pageA, pageB } = await pairedPages(browser, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600, baseOverrideA: proxyToA.url });
            await createWorldBook(pageA, 'Peer Lore');
            await createWorldBook(pageB, 'Fen Lantern');
            await openLanSyncPanel(pageB);
            holdNextManifest = true;
            await backendCard(pageB, 'A device').locator('[data-act="sync-now"]').click();
            await manifestReached;
            await closeAllPopups(pageB);
            const saved = pageB.waitForResponse(worldSaved('Marsh lights'));
            await addWorldEntry(pageB, { key: 'fen', content: 'Marsh lights gather at the Fen Lantern.' });
            expect((await saved).status()).toBe(200);
            releaseManifest();
            await expect.poll(() => readUserFile(B, 'worlds/Peer Lore.json') !== null, { timeout: 60_000 }).toBe(true);
            await expect.poll(() => readUserFile(B, 'worlds/Fen Lantern.json') ?? '', { timeout: 30_000 }).toContain('Marsh lights');
            await expect.poll(() => Object.values(JSON.parse(readUserFile(B, 'worlds/Fen Lantern.json')).entries).map(entry => entry.key), { timeout: 30_000 }).toEqual([['fen']]);
            await expect(pageB.locator('.toast-error')).toHaveCount(0);
        } finally {
            releaseManifest?.();
            await proxyToA.close();
        }
    });
});

// ---------------------------------------------------------------------------
// 4. Dirty-category propagation — content categories
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — dirty categories (content)', () => {
    test('a UI edit in each content category reaches the other device after the idle delay', async ({ browser, resources }) => {
        test.setTimeout(10 * 60_000);
        const CATEGORIES = ['worlds', 'characters', 'chats', 'backgrounds', 'image-metadata', 'stats', 'skills', 'card-apps', 'vectors'];
        const IDLE_SECONDS = 2;

        const mock = await startMockLLM({});
        const tmp = (await resources.directory('sync-dirty')).path;
        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'dirty-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'dirty-B' });
        const added = (before, rel) => listed(B, rel).filter(entry => !before.includes(entry));

        for (const server of [A, B]) {
            writeCharacterPng({ dataRoot: server.dataRoot, avatarFile: 'Seraphina.png', card: { name: 'Seraphina', first_mes: 'Welcome back to the glade.' } });
            const chatDir = path.join(userRootOf(server), 'chats', 'Seraphina');
            fs.mkdirSync(chatDir, { recursive: true });
            fs.writeFileSync(path.join(chatDir, 'Dawn Patrol.jsonl'), [
                { user_name: 'User', character_name: 'Seraphina', create_date: '2026-10-01@10h00m00s', chat_metadata: { integrity: '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a' } },
                { name: 'Seraphina', is_user: false, mes: 'The patrol leaves at first light.', send_date: '2026-10-01@10h00m01s' },
                { name: 'User', is_user: true, mes: 'I will carry the lantern.', send_date: '2026-10-01@10h00m02s' },
            ].map(line => JSON.stringify(line)).join('\n'));
            fs.mkdirSync(path.join(userRootOf(server), 'groups'), { recursive: true });
            fs.writeFileSync(path.join(userRootOf(server), 'groups', 'g1.json'), JSON.stringify({
                id: 'g1', name: 'Glade Watch', members: ['Seraphina.png'], avatar_url: '', allow_self_responses: false,
                activation_strategy: 1, generation_mode: 0, disabled_members: [], chat_metadata: {}, fav: false, chat_id: 'gc1', chats: ['gc1'], auto_mode_delay: 5,
            }, null, 4));
        }

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);
            await openTopDrawer(pageA, 'sys-settings-button');
            await pageA.locator('.connection_profile_mode_tab[data-mode="embed"]').click();
            await pageA.locator('#create_embedding_profile').click();
            const embedding = pageA.locator('#connection_profile_embed_editor');
            await embedding.locator('[data-field="name"]').fill('Sync embedding fixture');
            await embedding.locator('[data-field="name"]').blur();
            await embedding.locator('[data-field="source"]').selectOption('openai');
            await embedding.locator('[data-field="model"]').fill('mock-embed');
            await embedding.locator('[data-field="model"]').blur();
            await embedding.locator('[data-field="api-url"]').fill(mock.baseURL);
            await embedding.locator('[data-field="api-url"]').blur();
            await embedding.locator('[data-field="proxy-password"]').fill('mock-embed-key');
            await embedding.locator('[data-field="proxy-password"]').blur();
            await closeTopDrawer(pageA, 'sys-settings-button');
            await openExtensionsDrawer(pageA);
            await openInlineDrawer(pageA, 'vectors_container');
            await pageA.locator('#vectors_embedding_profile').selectOption({ label: 'Sync embedding fixture' });
            await closeTopDrawer(pageA, 'extensions-settings-button');
            const pairedSince = Date.now();
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: CATEGORIES });
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: CATEGORIES, localLabel: 'A device' })).toBe('success');
            await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });
            await closeAllPopups(pageA);
            await closeWorkbench(pageA);
            await openLanSyncPanel(pageA);
            await setSyncSchedule(pageA, { idleSeconds: IDLE_SECONDS, pollSeconds: 3600 });
            await closeAllPopups(pageA);
            await closeWorkbench(pageA);
            await closeAllPopups(pageB);
            await waitForBackgroundSync(pageA, { since: pairedSince });
            await waitForBackgroundSync(pageB, { since: pairedSince });

            const writes = recordDirtyWrites(pageA);
            const step = categoryStep(pageA, writes, { idleMs: IDLE_SECONDS * 1000 });

            await step('worlds', {
                ownRoute: /^\/api\/worldinfo\/patch\/?$/,
                prepare: () => createWorldBook(pageA, 'Dawn Notes'),
                edit: () => addWorldEntry(pageA, { content: 'The patrol crosses the ford at first light.' }),
                arrived: () => (readUserFile(B, 'worlds/Dawn Notes.json') ?? '').includes('crosses the ford'),
            });

            const larkCard = { name: 'Lark', description: 'A scout who maps the eastern ridge.', first_mes: 'The ridge is clear.', tags: [] };
            const lark = path.join(tmp, 'lark.png');
            fs.writeFileSync(lark, writePngCard(fs.readFileSync(SAMPLE_PNG), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...larkCard, data: larkCard })));
            await step('characters', {
                ownRoute: /^\/api\/characters\/import\/?$/,
                prepare: () => openCharacterList(pageA),
                edit: () => importCharacterFile(pageA, { filePath: lark, expectedName: 'Lark' }),
                arrived: () => {
                    const file = path.join(userRootOf(B), 'characters', 'Lark.png');
                    return fs.existsSync(file) && readPngCard(fs.readFileSync(file)).includes('eastern ridge');
                },
            });

            await step('groups', {
                ownRoute: /^\/api\/groups\/edit\/?$/,
                prepare: async () => {
                    await openCharacterList(pageA);
                    await pageA.locator('#rm_print_characters_block .group_select', { hasText: 'Glade Watch' }).click();
                    await pageA.waitForFunction(() => window.Luker.getContext().getCurrentChatId() === 'gc1', null, { timeout: 30_000 });
                },
                edit: () => pageA.locator('#rm_group_chat_name').fill('Glade Watch at Dawn'),
                arrived: () => (readUserFile(B, 'groups/g1.json') ?? '').includes('Glade Watch at Dawn'),
            });

            const bg = path.join(tmp, 'dawn-glade.png');
            fs.copyFileSync(SAMPLE_PNG, bg);
            await step('backgrounds', {
                ownRoute: /^\/api\/backgrounds\/rename\/?$/,
                prepare: async () => {
                    await pageA.locator('#add_bg_button').setInputFiles(bg);
                    await pageA.locator('#backgrounds-drawer-toggle').click();
                    await pageA.locator('#bg_menu_content .bg_example[bgfile="dawn-glade.png"]').waitFor({ state: 'visible' });
                },
                edit: async () => {
                    const tile = pageA.locator('#bg_menu_content .bg_example[bgfile="dawn-glade.png"]');
                    await tile.hover();
                    await tile.locator('.jg-edit').click();
                    const renamePopup = pageA.locator('dialog.popup[open]', { hasText: 'Enter new background name' });
                    await renamePopup.locator('.popup-input').fill('dawn-meadow');
                    await renamePopup.locator('.popup-button-ok').click();
                },
                arrived: () => fs.existsSync(path.join(userRootOf(B), 'backgrounds', 'dawn-meadow.png')) && !fs.existsSync(path.join(userRootOf(B), 'backgrounds', 'dawn-glade.png')),
            });

            await step('image-metadata', {
                ownRoute: /^\/api\/image-metadata\/folders\/create\/?$/,
                edit: async () => {
                    await pageA.locator('#bg_add_folder_button').click();
                    const folderPopup = pageA.locator('dialog.popup[open]', { hasText: 'Enter folder name' });
                    await folderPopup.locator('.popup-input').fill('Dawn Skies');
                    await folderPopup.locator('.popup-button-ok').click();
                },
                arrived: () => (readUserFile(B, 'image-metadata.json') ?? '').includes('Dawn Skies'),
            });

            const statsBefore = readUserFile(B, 'stats.json');
            await step('stats', {
                ownRoute: /^\/api\/stats\/recreate\/?$/,
                prepare: async () => {
                    await openUserSettingsDrawer(pageA);
                    await selectUserSettingsCategory(pageA, 'advanced');
                    await pageA.locator('#debug_menu').click();
                },
                edit: () => pageA.locator('#debug_table [data-debug-function="refreshStats"]').click(),
                arrived: () => {
                    const stats = readUserFile(B, 'stats.json');
                    return stats !== statsBefore && stats === readUserFile(A, 'stats.json');
                },
            });
            await closeAllPopups(pageA);
            await closeWorkbench(pageA);

            const skillPrompt = text => pageA.locator('dialog.popup[open]', { hasText: text });
            await step('skills', {
                ownRoute: /^\/api\/skills\/global\/?$/,
                prepare: async () => {
                    const lens = await openOrchWorkspace(pageA, 'setup');
                    await lens.locator('.ol-setup-bar button').filter({ hasText: /^(Manage skills\.\.\.|管理技能.*)$/i }).first().click();
                    await pageA.locator('.popup .luker_skill_manager [data-skill-toolbar="create"]').click();
                    await skillPrompt('Skill name').locator('.popup-input').fill('dawn-watch');
                    await skillPrompt('Skill name').locator('.popup-button-ok').click();
                    await skillPrompt('One-line description').locator('.popup-input').fill('Use when the dawn patrol sets out.');
                    await skillPrompt('One-line description').locator('.popup-button-ok').click();
                    await skillPrompt('Install new skill into scope').waitFor({ state: 'visible' });
                },
                edit: () => skillPrompt('Install new skill into scope').locator('.popup-button-ok').click(),
                arrived: () => readUserFile(B, 'skills/global/dawn-watch/SKILL.md') !== null,
            });
            await closeAllPopups(pageA);
            await closeWorkbench(pageA);

            const v2 = {
                name: 'Wren', description: 'A tidewright who reads the western channel.', first_mes: 'The tide is turning.', tags: [],
                extensions: { card_app: { enabled: true, entry: 'index.js', files: { 'index.js': 'export function init() {}\n' } } },
            };
            const card = path.join(tmp, 'wren.png');
            fs.writeFileSync(card, writePngCard(fs.readFileSync(SAMPLE_PNG), JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', ...v2, data: v2 })));
            const cardAppsBefore = listed(B, 'card-apps');
            await step('card-apps', {
                ownRoute: /^\/api\/characters\/import\/?$/,
                prepare: () => openCharacterList(pageA),
                edit: () => importCharacterFile(pageA, { filePath: card, expectedName: 'Wren' }),
                arrived: () => added(cardAppsBefore, 'card-apps').length > 0,
            });

            const vectorsBefore = listed(B, 'vectors');
            await step('vectors', {
                ownRoute: /^\/api\/vector\/insert\/?$/,
                prepare: async () => {
                    await selectCharacterByName(pageA, 'Seraphina');
                    await openChatByName(pageA, 'Dawn Patrol');
                    await openExtensionsDrawer(pageA);
                    await openInlineDrawer(pageA, 'vectors_container');
                    await pageA.locator('#vectors_enabled_chats').check();
                },
                edit: () => pageA.locator('#vectors_vectorize_all').click(),
                arrived: () => added(vectorsBefore, 'vectors').length > 0,
            });
        } finally {
            await ctxA.close();
            await ctxB.close();
            await mock.stop();
        }
    });
});

// ---------------------------------------------------------------------------
// 5. Dirty-category propagation — settings, presets, media, and extensions
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — dirty categories (settings, presets, media, extensions)', () => {
    test.use({ actionTimeout: 15_000 });

    async function newestPopup(page) {
        const id = await page.locator('dialog.popup[open]').last().getAttribute('data-id');
        return page.locator(`dialog.popup[data-id="${id}"]`);
    }

    async function answerInput(page, trigger, value) {
        await page.locator(trigger).first().click();
        await page.locator('dialog.popup[open] .popup-input:visible').last().waitFor();
        const popup = await newestPopup(page);
        await popup.locator('.popup-input').fill(value);
        await popup.locator('.popup-button-ok').click();
        await popup.waitFor({ state: 'detached', timeout: 10_000 });
    }

    async function acceptConfirm(page) {
        await page.locator('dialog.popup[open] .popup-button-ok:visible').last().waitFor();
        const popup = await newestPopup(page);
        await popup.locator('.popup-button-ok').click();
        await popup.waitFor({ state: 'detached', timeout: 10_000 });
    }

    async function chooseFile(page, trigger, file) {
        const chooser = page.waitForEvent('filechooser');
        await trigger.click();
        await (await chooser).setFiles(file);
    }

    async function openDetails(page, summary) {
        const details = page.locator('details', { has: page.locator('summary', { hasText: summary }) }).first();
        if (await details.getAttribute('open') === null) await details.locator('summary').click();
    }

    async function selectMainApi(page, api) {
        await openTopDrawer(page, 'sys-settings-button');
        await page.locator('#main_api').selectOption(api);
    }

    async function openTitledInlineDrawer(page, title) {
        const drawer = page.locator('.inline-drawer', { has: page.locator('> .inline-drawer-toggle', { hasText: title }) }).first();
        const content = drawer.locator('> .inline-drawer-content');
        if (!(await content.isVisible())) await drawer.locator('> .inline-drawer-toggle').click();
        await content.waitFor({ state: 'visible', timeout: 5000 });
    }

    async function selectCharacter(page, name) {
        await openTopDrawer(page, 'rightNavHolder');
        await page.locator('#rm_button_characters').click();
        await page.locator('#rm_print_characters_block .character_select', { has: page.locator(`.avatar[title$="File: ${name}.png"]`) }).click();
        await closeTopDrawer(page, 'rightNavHolder');
    }

    test('a UI edit in each settings, preset, media and extension category reaches the other device after the idle delay', async ({ browser, resources }) => {
        test.setTimeout(15 * 60_000);
        const CATEGORIES = ['settings', 'secrets', 'themes', 'movingUI', 'openai-presets', 'textgen-presets', 'koboldai-presets', 'novelai-presets', 'instruct', 'context',
            'sysprompt', 'reasoning', 'quickreplies', 'comfy-workflows', 'assets', 'extensions', 'avatars', 'user-images', 'user-files'];
        const IDLE_SECONDS = 2;

        const mock = await startMockLLM({});
        const tmp = (await resources.directory('dirty2-trace')).path;
        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'dirty2-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'dirty2-B' });

        for (const server of [A, B]) {
            const root = userRootOf(server);
            writeCharacterPng({ dataRoot: server.dataRoot, avatarFile: 'Seraphina.png', card: { name: 'Seraphina', first_mes: 'Welcome back to the glade.' } });
            fs.mkdirSync(path.join(root, 'assets', 'ambient'), { recursive: true });
            fs.copyFileSync(SAMPLE_PNG, path.join(root, 'assets', 'ambient', 'glade-rain.mp3'));
            fs.mkdirSync(path.join(root, 'user', 'files'), { recursive: true });
            fs.writeFileSync(path.join(root, 'user', 'files', 'glade-assets.json'), JSON.stringify([
                { id: 'glade-rain.mp3', type: 'ambient', name: 'Glade rain', description: 'Rain over the glade.', url: `${A.baseURL}/user/files/glade-rain.mp3` },
            ]));
            fs.writeFileSync(path.join(root, 'user', 'files', 'glade-ledger.txt'), 'The spring rises beneath the white stones.');
            fs.mkdirSync(path.join(root, 'extensions', 'glade-notes'), { recursive: true });
            fs.writeFileSync(path.join(root, 'extensions', 'glade-notes', 'manifest.json'), JSON.stringify({ display_name: 'Glade Notes', js: 'index.js', author: 'luker-e2e', version: '1.0.0' }));
            fs.writeFileSync(path.join(root, 'extensions', 'glade-notes', 'index.js'), '');
        }

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        let ctxBOpen = true;
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);
            for (const page of [pageA, pageB]) {
                await openTopDrawer(page, 'sys-settings-button');
                await page.locator('#main_api').selectOption('openai');
                await page.locator('#chat_completion_source').selectOption('custom');
                await page.locator('#custom_api_url_text').fill(mock.baseURL);
                await page.locator('#custom_api_url_text').blur();
                await page.locator('#custom_model_id').fill('mock-gpt-4o');
                await page.locator('#custom_model_id').blur();
                await closeTopDrawer(page, 'sys-settings-button');
            }
            await expect.poll(() => [A, B].every(server => readJson(server, 'settings.json').oai_settings?.custom_url === mock.baseURL)).toBe(true);
            const pairedSince = Date.now();
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: CATEGORIES });
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: CATEGORIES, localLabel: 'A device' })).toBe('success');
            await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });
            await closeAllPopups(pageA);
            await openLanSyncPanel(pageA);
            await setSyncSchedule(pageA, { idleSeconds: IDLE_SECONDS, pollSeconds: 3600 });
            await closeAllPopups(pageA);
            await closeAllPopups(pageB);
            await waitForBackgroundSync(pageA, { since: pairedSince });
            await waitForBackgroundSync(pageB, { since: pairedSince });
            await ctxB.close();
            ctxBOpen = false;

            const writes = recordDirtyWrites(pageA);
            const step = categoryStep(pageA, writes, {
                idleMs: IDLE_SECONDS * 1000,
                allowAccompanyingWrites: true,
            });

            const fastUiBefore = readJson(A, 'settings.json').power_user.fast_ui_mode;
            await step('settings', {
                ownRoute: /^\/api\/settings\/(save|patch)\/?$/,
                prepare: async () => {
                    await openTopDrawer(pageA, 'user-settings-button');
                    await answerInput(pageA, '#ui-preset-save-button', 'Glade Dusk');
                    await openUserSettingsDisclosure(pageA, 'us_appearance_more');
                },
                edit: () => pageA.locator('#fast_ui_mode').click(),
                arrived: () => readJson(B, 'settings.json').power_user.fast_ui_mode === !fastUiBefore,
            });

            const noShadowsBefore = Boolean(readJson(A, 'themes/Glade Dusk.json')?.noShadows);
            await step('themes', {
                ownRoute: /^\/api\/themes\/save\/?$/,
                prepare: async () => {
                    await openUserSettingsDisclosure(pageA, 'us_appearance_custom');
                    await pageA.locator('#noShadowsmode').click();
                },
                edit: () => pageA.locator('#ui-preset-update-button').click(),
                arrived: () => readJson(B, 'themes/Glade Dusk.json')?.noShadows === !noShadowsBefore,
            });

            await step('movingUI', {
                ownRoute: /^\/api\/moving-ui\/save\/?$/,
                prepare: async () => {
                    await openUserSettingsDisclosure(pageA, 'us_appearance_panels');
                    await pageA.locator('#movingUImode').check();
                    await answerInput(pageA, '#movingui-preset-save-button', 'Glade Layout');
                    await closeTopDrawer(pageA, 'user-settings-button');
                    const grip = await pageA.locator('#sheldheader').boundingBox();
                    await pageA.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
                    await pageA.mouse.down();
                    await pageA.mouse.move(grip.x + grip.width / 2 - 60, grip.y + grip.height / 2 + 40, { steps: 8 });
                    await pageA.mouse.up();
                    await openTopDrawer(pageA, 'user-settings-button');
                },
                edit: () => answerInput(pageA, '#movingui-preset-save-button', 'Glade Layout'),
                arrived: () => readJson(B, 'movingUI/Glade Layout.json')?.movingUIState?.sheld !== undefined,
            });

            const keyManager = pageA.locator('dialog.popup[open]', { has: pageA.locator('.secretKeyManager') });
            await step('secrets', {
                ownRoute: /^\/api\/secrets\/rename\/?$/,
                prepare: async () => {
                    await openTopDrawer(pageA, 'sys-settings-button');
                    await pageA.locator('.manage-api-keys[data-key="api_key_custom"]').click();
                    await keyManager.locator('button[data-action="add-secret"]').click();
                    await pageA.locator('dialog.popup[open] #newSecretLabel').waitFor();
                    const addPopup = await newestPopup(pageA);
                    await addPopup.locator('.popup-input').fill('sk-glade-e2e');
                    await addPopup.locator('#newSecretLabel').fill('Glade draft');
                    await addPopup.locator('.popup-button-ok').click();
                    await keyManager.locator('.secretKeyManagerItem', { hasText: 'Glade draft' }).waitFor({ state: 'visible' });
                },
                edit: () => answerInput(pageA, '.secretKeyManagerItem:has-text("Glade draft") button[data-action="rename-secret"]', 'Glade key'),
                arrived: () => (readUserFile(B, 'secrets.json') ?? '').includes('Glade key'),
            });
            await closeAllPopups(pageA);

            await step('openai-presets', {
                ownRoute: /^\/api\/presets\/save\/?$/,
                prepare: async () => {
                    await openTopDrawer(pageA, 'ai-config-button');
                    await answerInput(pageA, '#new_oai_preset', 'Glade OAI');
                    const selectedAt = Date.now();
                    await expect.poll(() => writes.inFlight.size === 0 && Date.now() - Math.max(writes.at(-1)?.at ?? 0, writes.lastSentAt, selectedAt) >= IDLE_SECONDS * 1000,
                        { timeout: 30_000, message: 'OpenAI preset application finishes before editing' }).toBe(true);
                    await openTitledInlineDrawer(pageA, 'Generation Parameters');
                    await pageA.locator('#temp_openai').press('Home');
                    await pageA.locator('#temp_openai').press('ArrowRight');
                },
                edit: () => answerInput(pageA, '#new_oai_preset', 'Glade OAI'),
                arrived: () => readJson(B, 'OpenAI Settings/Glade OAI.json')?.temperature === 0.01,
            });

            for (const { api, label, dir, name, counter, field, temperature, settingsKey } of [
                { api: 'textgenerationwebui', label: 'textgen-presets', dir: 'TextGen Settings', name: 'Glade TG', counter: '#temp_counter_textgenerationwebui', field: 'temp', temperature: 0.01, settingsKey: 'textgenerationwebui_settings' },
                { api: 'kobold', label: 'koboldai-presets', dir: 'KoboldAI Settings', name: 'Glade Kobold', counter: '#temp_counter', field: 'temp', temperature: 0.01, settingsKey: 'kai_settings' },
                { api: 'novel', label: 'novelai-presets', dir: 'NovelAI Settings', name: 'Glade Novel', counter: '#temp_counter_novel', field: 'temperature', temperature: 0.11, settingsKey: 'nai_settings' },
            ]) {
                await step(label, {
                    ownRoute: /^\/api\/presets\/save\/?$/,
                    prepare: async () => {
                        await selectMainApi(pageA, api);
                        await openTopDrawer(pageA, 'ai-config-button');
                        await answerInput(pageA, `[data-preset-manager-new="${api}"]`, name);
                        const selectedAt = Date.now();
                        await expect.poll(() => writes.inFlight.size === 0 && Date.now() - Math.max(writes.at(-1)?.at ?? 0, writes.lastSentAt, selectedAt) >= IDLE_SECONDS * 1000,
                            { timeout: 30_000, message: `${label}: preset application finishes before editing` }).toBe(true);
                        const sliderId = await pageA.locator(counter).getAttribute('data-for');
                        await pageA.locator(`#${sliderId}`).press('Home');
                        await pageA.locator(`#${sliderId}`).press('ArrowRight');
                        await expect(pageA.locator(counter)).toHaveValue(String(temperature));
                        await expect.poll(() => readJson(A, 'settings.json')[settingsKey]?.[field],
                            { timeout: 10_000, message: `${label}: edited runtime settings persist` }).toBe(temperature);
                    },
                    edit: async () => {
                        await pageA.locator(`[data-preset-manager-update="${api}"]`).click();
                        await expect.poll(() => readJson(A, `${dir}/${name}.json`)?.[field], { message: `${label}: local preset value` }).toBe(temperature);
                    },
                    arrived: () => readJson(B, `${dir}/${name}.json`)?.[field] === temperature,
                });
            }

            for (const { kind, name, textarea, details } of [
                { kind: 'instruct', name: 'Glade Instruct', textarea: '#instruct_input_sequence' },
                { kind: 'context', name: 'Glade Context', textarea: '#context_example_separator' },
                { kind: 'sysprompt', name: 'Glade Prompt', textarea: '#sysprompt_content' },
                { kind: 'reasoning', name: 'Glade Reasoning', textarea: '#reasoning_prefix', details: 'Reasoning Formatting' },
            ]) {
                const marker = `${name} marker`;
                await step(kind, {
                    ownRoute: /^\/api\/presets\/save\/?$/,
                    prepare: async () => {
                        await selectMainApi(pageA, 'textgenerationwebui');
                        await openTopDrawer(pageA, 'advanced-formatting-button');
                        if (details) await openDetails(pageA, details);
                        await answerInput(pageA, `[data-preset-manager-new="${kind}"]`, name);
                        const selectedAt = Date.now();
                        await expect.poll(() => writes.inFlight.size === 0 && Date.now() - Math.max(writes.at(-1)?.at ?? 0, writes.lastSentAt, selectedAt) >= IDLE_SECONDS * 1000,
                            { timeout: 30_000, message: `${kind}: template application finishes before editing` }).toBe(true);
                        await pageA.locator(textarea).fill(marker);
                    },
                    edit: () => pageA.locator(`[data-preset-manager-update="${kind}"]`).click(),
                    arrived: () => (readUserFile(B, `${kind}/${name}.json`) ?? '').includes(marker),
                });
            }

            await step('quickreplies', {
                ownRoute: /^\/api\/quick-replies\/save\/?$/,
                prepare: async () => {
                    await openExtensionsDrawer(pageA);
                    await openInlineDrawer(pageA, 'qr_container');
                    await answerInput(pageA, '#qr--set-new', 'Glade Replies');
                },
                edit: () => pageA.locator('#qr--disableSend').click(),
                arrived: () => readJson(B, 'QuickReplies/Glade Replies.json')?.disableSend === true,
            });

            const workflowEditor = pageA.locator('dialog.popup[open]', { has: pageA.locator('#sd_comfy_workflow_editor_workflow') });
            await step('comfy-workflows', {
                ownRoute: /^\/api\/sd\/comfy\/save-workflow\/?$/,
                prepare: async () => {
                    await openInlineDrawer(pageA, 'sd_container');
                    await pageA.locator('#sd_source').selectOption('comfy');
                    await answerInput(pageA, '#sd_comfy_new_workflow', 'glade-workflow');
                    await workflowEditor.locator('.popup-button-cancel').click();
                    await workflowEditor.waitFor({ state: 'detached' });
                },
                edit: async () => {
                    await pageA.locator('#sd_comfy_open_workflow_editor').click();
                    await workflowEditor.locator('#sd_comfy_workflow_editor_workflow').fill('{"glade": "%prompt%"}');
                    await workflowEditor.locator('.popup-button-ok').click();
                },
                arrived: () => (readUserFile(B, 'user/workflows/glade-workflow.json') ?? '').includes('glade'),
            });

            const assetButton = pageA.locator('#assets_install_ambient_0');
            await step('assets', {
                ownRoute: /^\/api\/assets\/delete\/?$/,
                prepare: async () => {
                    await openInlineDrawer(pageA, 'assets_container');
                    await pageA.locator('#assets-json-url-field').fill(`${A.baseURL}/user/files/glade-assets.json`);
                    await pageA.locator('#assets-connect-button').click();
                    await acceptConfirm(pageA);
                    await expect(assetButton.locator('i')).toHaveClass(/fa-check/);
                },
                edit: () => assetButton.click(),
                arrived: () => !exists(B, 'assets/ambient/glade-rain.mp3'),
            });

            const imagesBefore = listed(B, 'user/images');
            const gallery = pageA.locator('#gallery');
            await step('user-images', {
                ownRoute: /^\/api\/images\/upload\/?$/,
                prepare: async () => {
                    await closeTopDrawer(pageA, 'extensions-settings-button');
                    await selectCharacter(pageA, 'Seraphina');
                    const selectedAt = Date.now();
                    await expect.poll(() => writes.inFlight.size === 0 && Date.now() - Math.max(writes.at(-1)?.at ?? 0, writes.lastSentAt, selectedAt) >= IDLE_SECONDS * 1000,
                        { timeout: 30_000, message: 'character selection finishes before opening the gallery' }).toBe(true);
                    await pageA.locator('#extensionsMenuButton').click();
                    await pageA.locator('#show_gallery_wand_button').click();
                    await gallery.getByText('Add Image').waitFor({ state: 'visible' });
                },
                edit: () => chooseFile(pageA, gallery.getByText('Add Image'), SAMPLE_PNG),
                arrived: () => listed(B, 'user/images').some(entry => !imagesBefore.includes(entry) && entry.endsWith('.png')),
            });

            const ledger = pageA.locator('.characterAttachmentsList .attachmentListItem', { hasText: 'Glade ledger.txt' });
            let ledgerRelative;
            await step('user-files', {
                ownRoute: /^\/api\/files\/delete\/?$/,
                prepare: async () => {
                    await gallery.locator('.dragClose').click();
                    await pageA.locator('#extensionsMenuButton').click();
                    await pageA.locator('#manageAttachments').click();
                    await pageA.locator('.characterAttachmentsTitle .openActionModalButton').click();
                    const chooser = pageA.waitForEvent('filechooser');
                    await pageA.locator('.actionButtonsModal .actionButton', { hasText: 'File' }).click();
                    await (await chooser).setFiles({ name: 'Glade ledger.txt', mimeType: 'text/plain', buffer: Buffer.from('The spring rises beneath the white stones.') });
                    await ledger.waitFor({ state: 'visible' });
                    ledgerRelative = (await ledger.getAttribute('data-attachment-url')).replace(/^\//, '');
                    await expect.poll(() => readUserFile(B, ledgerRelative), { timeout: 60_000, message: 'the imported attachment reaches the receiver before the measured deletion' }).toBe('The spring rises beneath the white stones.');
                },
                edit: async () => {
                    await ledger.locator('.deleteAttachmentButton').click();
                    await acceptConfirm(pageA);
                },
                arrived: () => !exists(B, ledgerRelative),
            });
            await closeAllPopups(pageA);

            const persona = path.join(tmp, 'persona.png');
            fs.copyFileSync(SAMPLE_PNG, persona);
            const avatarBefore = bytesOf(B, 'User Avatars/user-default.png');
            await step('avatars', {
                ownRoute: /^\/api\/avatars\/upload\/?$/,
                prepare: () => openPersonaPanel(pageA),
                edit: async () => {
                    await chooseFile(pageA, pageA.locator('#persona_set_image_button'), persona);
                    await acceptConfirm(pageA);
                },
                arrived: () => {
                    const avatar = bytesOf(B, 'User Avatars/user-default.png');
                    return !avatar.equals(avatarBefore) && avatar.equals(bytesOf(A, 'User Avatars/user-default.png'));
                },
            });

            await step('extensions', {
                ownRoute: /^\/api\/extensions\/delete\/?$/,
                prepare: async () => {
                    await openExtensionsDrawer(pageA);
                    await pageA.locator('#extensions_details').click();
                    await pageA.locator('.extensions_info .extension_block', { hasText: 'Glade Notes' }).waitFor({ state: 'visible' });
                },
                edit: async () => {
                    await pageA.locator('.extensions_info .extension_block', { hasText: 'Glade Notes' }).locator('.btn_delete').click();
                    await acceptConfirm(pageA);
                },
                arrived: () => !exists(B, 'extensions/glade-notes'),
            });
        } finally {
            await ctxA.close();
            if (ctxBOpen) await ctxB.close();
            await mock.stop();
        }
    });
});
