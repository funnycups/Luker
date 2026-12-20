// Concurrency: both devices syncing at once converge, an edit made while
// a run talks to the peer is kept and synced by the follow-up run, and a
// save during an active sync completes without failing.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import http from 'node:http';

import { startHttpFixture } from '../../sync/_lib/network-fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import { createWorldBook, addWorldEntry, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { openLanSyncPanel, backendCard, generatePairingLink, acceptPairingLink, clickSyncNow, setSyncSchedule, closeAllPopups, readUserFile, waitForSyncPopup, listPopupConflicts, waitForBackgroundSync, conflictChoiceShowing, chooseConflictVersion, applyConflictChoices } from '../_lib/sync.js';

let fileScope;

test.beforeAll(async ({ workerResources }, testInfo) => {
    fileScope = await workerResources.scenario(testInfo.file);
});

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

async function start(testInfo) {
    A = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: `conc-${testInfo.testId}-A` });
    B = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: `conc-${testInfo.testId}-B` });
}
const worldSave = text => request => ['/api/worldinfo/edit', '/api/worldinfo/patch'].includes(new URL(request.url()).pathname) && (request.postData() ?? '').includes(text);
const worldSaved = text => response => worldSave(text)(response.request());

test.afterEach(async () => {
    for (const ctx of contexts) await ctx.close();
    contexts = [];
});

test.describe('LAN Sync — concurrency', () => {
    test.describe.configure({ timeout: 240_000 });

    test('both devices pushing at once converge', async ({ browser }, testInfo) => {
        await start(testInfo);
        const { pageA, pageB } = await pairedPages(browser, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600 });
        await createWorldBook(pageA, 'North Gate');
        await createWorldBook(pageB, 'South Gate');
        await openLanSyncPanel(pageA);
        await openLanSyncPanel(pageB);
        const [ra, rb] = await Promise.all([clickSyncNow(pageA, 'B device'), clickSyncNow(pageB, 'A device')]);
        expect([ra, rb]).toEqual(['success', 'success']);
        await expect.poll(() => [readUserFile(A, 'worlds/South Gate.json') !== null, readUserFile(B, 'worlds/North Gate.json') !== null], { timeout: 60_000 }).toEqual([true, true]);
    });

    test('an edit made while the network step runs is kept and synced by the follow-up run', async ({ browser }, testInfo) => {
        await start(testInfo);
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

    test('a save during an active sync completes instead of failing', async ({ browser }, testInfo) => {
        await start(testInfo);
        const { pageA, pageB } = await pairedPages(browser, { idleA: 3600, pollA: 3600, idleB: 3600, pollB: 3600 });
        await createWorldBook(pageA, 'Peer Lore');
        await createWorldBook(pageB, 'Fen Lantern');
        await openLanSyncPanel(pageB);
        await backendCard(pageB, 'A device').locator('[data-act="sync-now"]').click();
        await closeAllPopups(pageB);
        const saved = pageB.waitForResponse(worldSaved('Marsh lights'));
        await addWorldEntry(pageB, { key: 'fen', content: 'Marsh lights gather at the Fen Lantern.' });
        expect((await saved).status()).toBe(200);
        await expect.poll(() => readUserFile(B, 'worlds/Fen Lantern.json') ?? '', { timeout: 30_000 }).toContain('Marsh lights');
        await expect.poll(() => Object.values(JSON.parse(readUserFile(B, 'worlds/Fen Lantern.json')).entries).map(entry => entry.key), { timeout: 30_000 }).toEqual([['fen']]);
        await expect(pageB.locator('.toast-error')).toHaveCount(0);
    });
});
