// LAN Sync conflicts, Sync issues popup resolution, chat forks/restores, undo, and change propagation.

import { test, expect } from '../../harness/playwright.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';

import { resolveWarmupBundlesDir, startServer } from '../../harness/server.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    editMessageViaUI,
    reloadAndAwait,
    renameCurrentChatViaUI,
    selectCharacterByName,
} from '../_lib/page.js';
import { addWorldEntry, createWorldBook, deleteSelectedWorldBook, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { writeCharacterPng } from '../groups/_helpers.js';
import { normalizeDeviceLabel } from '../../../src/sync/device-label.js';
import {
    acceptPairingLink,
    accountWindow,
    applyConflictChoices,
    backendIdOf,
    chooseConflictVersion,
    clickSyncNow,
    clickUndoLastSync,
    closeAllPopups,
    closeSyncPopup,
    conflictChoiceShowing,
    conflictRow,
    dismissNotice,
    generatePairingLink,
    listPopupConflicts,
    listPopupNotices,
    openBranchFromNotice,
    openChatByName,
    openLanSyncPanel,
    readConflictDiff,
    readUserFile,
    setSyncDeviceLabel,
    setSyncSchedule,
    shadowMain,
    syncFlash,
    syncPopup,
    userRootOf,
    waitForBackgroundSync,
    waitForStatusChecks,
    waitForSyncPopup,
} from '../_lib/sync.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const GLADE = 'worlds/Glade.json';
const FERN = 'worlds/Fern Hollow.json';
const HOST_LABEL = normalizeDeviceLabel(os.hostname());
const ALREADY_HANDLED = /files were already handled on another device/;

const fileText = (server, rel) => readUserFile(server, rel) ?? '';
const holdsOnly = (server, kept, dropped) => {
    const text = fileText(server, GLADE);
    return text.includes(kept) && !text.includes(dropped);
};

async function historyOf(server, rel) {
    const id = backendIdOf(server);
    const gitdir = path.join(userRootOf(server), '.sync', id, 'repo.git');
    const texts = [];
    for (const entry of await git.log({ fs, gitdir, ref: await shadowMain(server, id) })) {
        const blob = await git.readBlob({ fs, gitdir, oid: entry.oid, filepath: rel }).catch(() => null);
        if (blob) texts.push(Buffer.from(blob.blob).toString('utf8'));
    }
    return texts;
}

async function versionText(server, rel, oid) {
    const id = backendIdOf(server);
    const gitdir = path.join(userRootOf(server), '.sync', id, 'repo.git');
    const blob = await git.readBlob({ fs, gitdir, oid });
    return Buffer.from(blob.blob).toString('utf8');
}

const statusChecks = page => page.evaluate(() => Number(document.body.dataset.syncStatusChecks || 0));
const versionsOf = (page, rel) => conflictRow(page, rel).locator('.dw-version');
const toastOf = (page, text) => accountWindow(page).locator('.dw-toast', { hasText: text });
const pendingPaths = page => page.evaluate(async () => (await (await fetch('/api/sync/v1/status')).json()).conflicts.map(c => c.path));
const conflictEntry = (page, rel) => page.evaluate(async relPath => (await (await fetch('/api/sync/v1/status')).json()).conflicts.find(entry => entry.path === relPath), rel);

async function corruptPending(server) {
    const gitdir = path.join(userRootOf(server), '.sync', backendIdOf(server), 'repo.git');
    const oid = await git.resolveRef({ fs, gitdir, ref: 'refs/heads/main' });
    const { oid: blob } = await git.readBlob({ fs, gitdir, oid, filepath: '.luker-sync/conflicts.json' });
    const object = path.join(gitdir, 'objects', blob.slice(0, 2), blob.slice(2));
    const bytes = fs.readFileSync(object);
    fs.writeFileSync(object, 'deliberately unreadable pending metadata');
    return () => fs.writeFileSync(object, bytes);
}

function seedWorld(server, rel) {
    fs.writeFileSync(path.join(userRootOf(server), ...rel.split('/')), JSON.stringify({ entries: {} }));
}

// ---------------------------------------------------------------------------
// 1. Pending conflicts on Sync now
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — pending conflicts after Sync now', () => {
    test('Sync now warns and leads back to the Sync issues page while a conflict is undecided', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const WORLD = 'worlds/pending-conflict.json';
        const worldFile = server => path.join(server.dataRoot, 'default-user', ...WORLD.split('/'));
        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'pending-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'pending-B' });
        fs.writeFileSync(worldFile(A), JSON.stringify({ name: 'pending-conflict', note: 'base' }));

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            const pairedSince = Date.now();
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');
            await waitForBackgroundSync(pageA, { since: pairedSince });
            await waitForBackgroundSync(pageB, { since: pairedSince });

            fs.writeFileSync(worldFile(A), JSON.stringify({ name: 'pending-conflict', note: 'edited on A' }));
            fs.writeFileSync(worldFile(B), JSON.stringify({ name: 'pending-conflict', note: 'edited on B' }));
            const editedSince = Date.now();

            expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
            await waitForSyncPopup(pageB);
            expect((await listPopupConflicts(pageB)).map(c => c.path)).toEqual([WORLD]);
            await closeSyncPopup(pageB);

            expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
            await waitForSyncPopup(pageB, 10_000);
            expect((await listPopupConflicts(pageB)).map(c => c.path)).toEqual([WORLD]);
            await closeSyncPopup(pageB);

            await waitForBackgroundSync(pageA, { since: editedSince });
            await awaitMainUI(pageA, A.baseURL);
            await waitForSyncPopup(pageA);
            await closeSyncPopup(pageA);
            await openLanSyncPanel(pageA);
            expect(await clickSyncNow(pageA, 'B device')).toBe('warning');
            await waitForSyncPopup(pageA, 10_000);
            expect((await listPopupConflicts(pageA)).map(c => c.path)).toEqual([WORLD]);
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Sync issues page (file conflicts, truncation, secrets masking, races)
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — Sync issues page', () => {
    test.describe.configure({ timeout: 240_000 });

    let A;
    let B;
    let contexts = [];

    async function startPopupPair(resources, testInfo, envB = {}) {
        A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `popup-${testInfo.testId}-A` });
        B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `popup-${testInfo.testId}-B`, extraEnv: envB });
        if (process.env.LUKER_TASK11_ACTUAL_JITLESS === '1') {
            for (const server of [A, B]) {
                const bundles = resolveWarmupBundlesDir(server.dataRoot);
                expect(bundles).toBeTruthy();
                await server.restart({ jitless: true, extraEnv: { LUKER_FORCE_JITLESS: '1', LUKER_PREBUILT_BUNDLES_DIR: bundles } });
            }
        }
        await testInfo.attach('actual-server-argv', {
            body: JSON.stringify([A, B].map(server => ({ port: server.port, dataRoot: server.dataRoot, argv: server.execArgv }))),
            contentType: 'application/json',
        });
    }

    async function pairedPopupPages(browser, deviceLabel, categories = ['worlds']) {
        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        contexts = [ctxA, ctxB];
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        await awaitMainUI(pageA, A.baseURL);
        await awaitMainUI(pageB, B.baseURL);
        const pairedSince = Date.now();
        await openLanSyncPanel(pageA);
        const link = await generatePairingLink(pageA, { label: 'B device', categories });
        await openLanSyncPanel(pageB);
        if (deviceLabel) await setSyncDeviceLabel(pageB, deviceLabel);
        expect(await acceptPairingLink(pageB, link, { categories, localLabel: 'A device' })).toBe('success');
        await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });
        await closeAllPopups(pageA);
        await openLanSyncPanel(pageA);
        await setSyncSchedule(pageA, { idleSeconds: 3600, pollSeconds: 3600 });
        await closeAllPopups(pageA);
        await closeAllPopups(pageB);
        await waitForBackgroundSync(pageA, { since: pairedSince });
        await waitForBackgroundSync(pageB, { since: pairedSince });
        await reloadAndAwait(pageB, B.baseURL);
        return { pageA, pageB };
    }

    async function conflictOnB(browser, books = ['Glade']) {
        const pages = await pairedPopupPages(browser);
        for (const [page, server, side] of [[pages.pageA, A, 'A'], [pages.pageB, B, 'B']]) {
            for (const book of books) {
                await selectWorldBook(page, book);
                await addWorldEntry(page, { key: 'oak', content: `from ${side}: the old oak of ${book} ${side === 'A' ? 'speaks at dusk' : 'sleeps'}.` });
                await expect.poll(() => fileText(server, `worlds/${book}.json`), { timeout: 30_000 }).toContain(`from ${side}`);
            }
        }
        await openLanSyncPanel(pages.pageB);
        expect(await clickSyncNow(pages.pageB, 'A device')).toBe('warning');
        await waitForSyncPopup(pages.pageB);
        return pages;
    }

    async function editAfterConflict(pageB) {
        await closeAllPopups(pageB);
        await selectWorldBook(pageB, 'Glade');
        await addWorldEntry(pageB, { key: 'moss', content: 'later B: moss covers the stones.' });
        await expect.poll(() => fileText(B, GLADE), { timeout: 30_000 }).toContain('later B');
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
        await reloadAndAwait(pageB, B.baseURL);
        await waitForSyncPopup(pageB);
    }

    test.afterEach(async () => {
        for (const ctx of contexts) await ctx.close();
        contexts = [];
    });

    test('a file conflict opens the Sync issues page on both devices and one resolution converges', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageA, pageB } = await conflictOnB(browser);
        expect(await listPopupConflicts(pageB)).toEqual([{ path: GLADE, stale: false }]);
        await expect(versionsOf(pageB, GLADE)).toHaveCount(2);
        await expect(versionsOf(pageB, GLADE).first()).toHaveAttribute('data-role', 'local');
        await expect(versionsOf(pageB, GLADE).first().locator('.dw-version-title')).toHaveText('This device\'s version');
        await expect(versionsOf(pageB, GLADE).nth(1)).toHaveAttribute('data-role', 'remote');
        await expect(versionsOf(pageB, GLADE).nth(1).locator('.dw-version-title')).toHaveText('Remote version');
        await expect(conflictRow(pageB, GLADE).locator('.dw-version[data-v="current"]')).toHaveCount(0);
        await reloadAndAwait(pageA, A.baseURL);
        await waitForSyncPopup(pageA);
        expect(await listPopupConflicts(pageA)).toEqual([{ path: GLADE, stale: false }]);
        await expect(versionsOf(pageA, GLADE)).toHaveCount(2);
        await expect(versionsOf(pageA, GLADE).first()).toHaveAttribute('data-role', 'local');
        const choiceA = await conflictChoiceShowing(pageA, GLADE, 'from A');
        await expect(versionsOf(pageA, GLADE).first()).toHaveAttribute('data-v', choiceA);
        await chooseConflictVersion(pageA, GLADE, choiceA);
        expect(await applyConflictChoices(pageA)).toBe('success');
        await expect.poll(() => [holdsOnly(A, 'from A', 'from B'), holdsOnly(B, 'from A', 'from B')], { timeout: 60_000 }).toEqual([true, true]);
        for (const [page, server] of [[pageA, A], [pageB, B]]) {
            await reloadAndAwait(page, server.baseURL);
            await waitForStatusChecks(page, 1);
            await expect(syncPopup(page)).toHaveCount(0);
        }
    });

    test('a multi-megabyte field is truncated in the diff instead of rendered in full', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        const HEAVY = 'worlds/Heavy.json';
        const heavyFile = server => path.join(userRootOf(server), ...HEAVY.split('/'));
        const heavyBook = content => JSON.stringify({ entries: { 0: { uid: 1, displayIndex: 0, comment: 'Heavy', content, key: ['heavy'] } } });
        fs.mkdirSync(path.dirname(heavyFile(A)), { recursive: true });
        fs.writeFileSync(heavyFile(A), heavyBook('x'.repeat(1_000_000)));
        const { pageB } = await pairedPopupPages(browser);
        fs.writeFileSync(heavyFile(A), heavyBook('a'.repeat(1_000_000)));
        fs.writeFileSync(heavyFile(B), heavyBook('b'.repeat(1_000_000)));
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
        await waitForSyncPopup(pageB);
        const row = conflictRow(pageB, HEAVY);
        await expect(row.locator('.syncConflictDiffSummary')).not.toHaveText('Comparing versions…', { timeout: 60_000 });
        const diff = row.locator('.syncConflictDiff').first();
        const entry = diff.locator('.syncDiffItem', { hasText: 'Heavy' }).first();
        await entry.locator('summary').click();
        const content = entry.locator('.syncDiffField', { hasText: 'Content' }).first();
        await content.locator('summary').click();
        const values = content.locator('.syncDiffValueText');
        await expect(values).toHaveCount(2);
        await expect.poll(async () => (await values.first().innerText()).length, { timeout: 30_000 }).toBe(4000);
        await expect(content.locator('.syncConflictDiffTruncated')).toContainText('1.0 MB total');
        const text = await diff.innerText();
        expect(text.length).toBeLessThan(100_000);
        await content.locator('.syncDiffLoadMore').click();
        await expect.poll(async () => (await values.first().innerText()).length, { timeout: 30_000 }).toBe(8000);
        await expect(content.locator('.syncConflictDiffTruncated')).toContainText('1.0 MB total');
    });

    test('a secrets conflict shows masked values and keeps the plaintext out of the page', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        const SECRETS = 'secrets.json';
        const document = (value, label, active) => JSON.stringify({ api_key_custom: [{ id: 'one', value, label, active }] });
        fs.writeFileSync(path.join(userRootOf(A), SECRETS), document('sk-base-secret-0000', 'base label', true));
        fs.writeFileSync(path.join(userRootOf(B), SECRETS), document('sk-base-secret-0000', 'base label', true));
        const { pageB } = await pairedPopupPages(browser, undefined, ['secrets']);
        fs.writeFileSync(path.join(userRootOf(A), SECRETS), document('sk-left-secret-AAAA', 'left label', true));
        fs.writeFileSync(path.join(userRootOf(B), SECRETS), document('sk-right-secret-BBBB', 'right label', false));
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
        await waitForSyncPopup(pageB);
        const row = conflictRow(pageB, SECRETS);
        await expect(row.locator('.syncConflictDiffSummary')).not.toHaveText('Comparing versions…', { timeout: 60_000 });
        const diff = await readConflictDiff(pageB, SECRETS);
        expect(diff.text).toContain('left label');
        expect(diff.text).toContain('right label');
        expect([...diff.ours, ...diff.theirs].filter(value => value.includes('********AAAA'))).toHaveLength(1);
        expect([...diff.ours, ...diff.theirs].filter(value => value.includes('********BBBB'))).toHaveLength(1);
        await expect(row).not.toContainText('sk-left-secret');
        await expect(row).not.toContainText('sk-right-secret');
    });

    test('a delayed pre-apply status cannot bring back a resolved conflict', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        let held;
        let releaseResponse;
        const captured = new Promise(resolve => { held = resolve; });
        const barrier = new Promise(resolve => { releaseResponse = resolve; });
        let delayed = false;
        await pageB.route('**/api/sync/v1/status', async route => {
            if (delayed) return route.continue();
            delayed = true;
            const response = await route.fetch();
            held();
            await barrier;
            await route.fulfill({ response });
        });
        await captured;
        const checks = await statusChecks(pageB);
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from B'));
        await chooseConflictVersion(pageB, FERN, await conflictChoiceShowing(pageB, FERN, 'from B'));
        fs.unlinkSync(path.join(userRootOf(B), FERN));
        fs.mkdirSync(path.join(userRootOf(B), FERN));
        expect(await applyConflictChoices(pageB)).toBe('error');
        releaseResponse();
        await waitForStatusChecks(pageB, checks + 1);
        await expect(conflictRow(pageB, GLADE)).toHaveCount(0);
        await expect(conflictRow(pageB, FERN)).toHaveCount(1);
        await pageB.unroute('**/api/sync/v1/status');
    });

    test('unreadable pending rows are unknown and identical recovery restores actions', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        const restore = await corruptPending(B);
        try {
            await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
            await expect(conflictRow(pageB, GLADE)).toHaveCount(1);
            for (const version of await versionsOf(pageB, GLADE).all()) await expect(version).toBeDisabled();
        } finally {
            restore();
        }
        await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
        for (const version of await versionsOf(pageB, GLADE).all()) await expect(version).toBeEnabled();
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from B'));
        expect(await applyConflictChoices(pageB)).toBe('success');
    });

    test('post-Apply pending read failure cannot complete a refused choice', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        await chooseConflictVersion(pageB, GLADE, 'theirs');
        fs.unlinkSync(path.join(userRootOf(B), GLADE));
        fs.mkdirSync(path.join(userRootOf(B), GLADE));
        let restore;
        await pageB.route('**/api/sync/v1/conflicts/resolve', async route => {
            const response = await route.fetch();
            expect((await response.json()).results[0].applied).toBe(false);
            restore = await corruptPending(B);
            await route.fulfill({ response });
        });
        try {
            expect(await applyConflictChoices(pageB)).toBe('error');
            await expect(conflictRow(pageB, GLADE)).toHaveCount(1);
            for (const version of await versionsOf(pageB, GLADE).all()) await expect(version).toBeDisabled();
            await expect(toastOf(pageB, 'Applied')).toHaveCount(0);
        } finally {
            restore?.();
        }
    });

    test('a fresh same-path conflict is visible on its first refresh after partial Apply', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        seedWorld(A, 'worlds/Willow.json');
        const { pageA, pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        let releaseStatus;
        const barrier = new Promise(resolve => { releaseStatus = resolve; });
        let applying = false;
        let heldReads = 0;
        let releasedReads = 0;
        let releaseRemaining;
        const remaining = new Promise(resolve => { releaseRemaining = resolve; });
        const routes = [];
        const holdStatus = route => {
            const task = (async () => {
                if (applying) return route.continue();
                const read = ++heldReads;
                await barrier;
                if (read > releasedReads) await remaining;
                await route.continue();
            })();
            routes.push(task.then(() => ({}), error => ({ error })));
            return task;
        };
        await pageB.route('**/api/sync/v1/status', holdStatus);
        try {
            await chooseConflictVersion(pageB, GLADE, 'theirs');
            await chooseConflictVersion(pageB, FERN, 'theirs');
            fs.unlinkSync(path.join(userRootOf(B), FERN));
            fs.mkdirSync(path.join(userRootOf(B), FERN));
            applying = true;
            expect(await applyConflictChoices(pageB)).toBe('error');
            applying = false;
            await expect(conflictRow(pageB, GLADE)).toHaveCount(0);
            await expect.poll(() => pendingPaths(pageA), { timeout: 60_000 }).toEqual([FERN]);
            const editorB = await contexts[1].newPage();
            await awaitMainUI(editorB, B.baseURL);
            await waitForStatusChecks(editorB, 1);
            await closeAllPopups(editorB);
            await reloadAndAwait(pageA, A.baseURL);
            await waitForStatusChecks(pageA, 1);
            await closeAllPopups(pageA);
            for (const [page, server, side] of [[pageA, A, 'A'], [editorB, B, 'B']]) {
                await selectWorldBook(page, 'Glade');
                await addWorldEntry(page, { key: `fresh-${side}`, content: `fresh conflict from ${side}` });
                await expect.poll(() => fileText(server, GLADE), { timeout: 30_000 }).toContain(`fresh conflict from ${side}`);
            }
            await openLanSyncPanel(editorB);
            expect(await clickSyncNow(editorB, 'A device')).toBe('warning');
            await expect.poll(() => heldReads).toBeGreaterThan(0);
            const before = await statusChecks(pageB);
            releasedReads = heldReads;
            releaseStatus();
            await waitForStatusChecks(pageB, before + releasedReads);
            if (heldReads > releasedReads) {
                const target = before + heldReads;
                releasedReads = heldReads;
                releaseRemaining();
                await waitForStatusChecks(pageB, target);
            }
            await expect(conflictRow(pageB, GLADE)).toBeVisible();
            expect((await readConflictDiff(pageB, GLADE)).text).toContain('fresh conflict');
            await closeSyncPopup(pageB);
            releaseRemaining();
            await pageB.unroute('**/api/sync/v1/status', holdStatus);
            await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
            await expect(syncPopup(pageB)).toHaveCount(0);
            await expect.poll(() => pendingPaths(pageA), { timeout: 60_000 }).toContain(GLADE);
            for (const [page, server, side] of [[pageA, A, 'A'], [editorB, B, 'B']]) {
                await reloadAndAwait(page, server.baseURL);
                await waitForStatusChecks(page, 1);
                await closeAllPopups(page);
                await selectWorldBook(page, 'Willow');
                await addWorldEntry(page, { key: side, content: `unseen Willow conflict ${side}` });
                await expect.poll(() => fileText(server, 'worlds/Willow.json'), { timeout: 30_000 }).toContain(`unseen Willow conflict ${side}`);
            }
            await openLanSyncPanel(editorB);
            expect(await clickSyncNow(editorB, 'A device')).toBe('warning');
            await waitForSyncPopup(pageB);
            await expect(conflictRow(pageB, GLADE)).toBeVisible();
            await expect(conflictRow(pageB, 'worlds/Willow.json')).toBeVisible();
        } finally {
            releaseStatus();
            releaseRemaining();
            await pageB.unroute('**/api/sync/v1/status', holdStatus);
            const errors = (await Promise.all(routes)).flatMap(settled => settled.error ? [settled.error] : []);
            expect(errors, 'Held conflict status routes must settle without errors').toEqual([]);
        }
    });

    test('a choice submitted with stale preview evidence after another tab resolves does not overwrite its decision', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        const other = await contexts[1].newPage();
        await awaitMainUI(other, B.baseURL);
        await waitForSyncPopup(other);
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from B'));
        await chooseConflictVersion(other, GLADE, await conflictChoiceShowing(other, GLADE, 'from A'));
        expect(await applyConflictChoices(other)).toBe('success');
        expect(await applyConflictChoices(pageB)).toBe('success');
        expect(holdsOnly(B, 'from A', 'from B')).toBe(true);
        await expect(toastOf(pageB, ALREADY_HANDLED)).toBeVisible();
    });

    test('a live edit before Apply is retained until refreshed previews receive overwrite confirmation', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        const otherTab = await contexts[1].newPage();
        await awaitMainUI(otherTab, B.baseURL);
        await closeAllPopups(otherTab);
        const shown = await pageB.evaluate(async () => (await (await fetch('/api/sync/v1/status')).json()).conflicts[0]);
        const choice = await conflictChoiceShowing(pageB, GLADE, 'from A');
        const chosenText = await versionText(B, GLADE, shown[choice]);
        await chooseConflictVersion(pageB, GLADE, choice);
        let releaseStatus;
        const barrier = new Promise(resolve => { releaseStatus = resolve; });
        let allowStatus = false;
        const requests = [];
        const holdStatus = route => {
            const request = (async () => { if (!allowStatus) await barrier; await route.continue(); })();
            requests.push(request.then(() => ({}), error => ({ error })));
            return request;
        };
        await contexts[1].route('**/api/sync/v1/status', holdStatus);
        try {
            await selectWorldBook(otherTab, 'Glade');
            await addWorldEntry(otherTab, { key: 'moss', content: 'later B: retained live edit' });
            await expect.poll(() => fileText(B, GLADE)).toContain('later B');
            const live = fileText(B, GLADE);
            const response = pageB.waitForResponse(r => r.url().endsWith('/conflicts/resolve'));
            const applying = applyConflictChoices(pageB);
            const refused = await response;
            expect(refused.request().postDataJSON()).toEqual([{ path: GLADE, choice, review: {
                backendId: shown.backendId, selectedOid: shown[choice], recordVersions: shown.recordVersions, currentVersions: shown.currentVersions,
            } }]);
            expect(await refused.json()).toMatchObject({ ok: true, results: [{ applied: false, committedBackends: [] }] });
            expect(fileText(B, GLADE)).toBe(live);
            allowStatus = true;
            releaseStatus();
            expect(await applying).toBe('error');
            await expect(conflictRow(pageB, GLADE)).toHaveAttribute('data-stale', 'true');
            expect((await readConflictDiff(pageB, GLADE, { index: 1 })).text).toContain('later B');
            await expect(conflictRow(pageB, GLADE).locator('.dw-version.on')).toHaveCount(0);
            await chooseConflictVersion(pageB, GLADE, choice);
            expect(await applyConflictChoices(pageB)).toBe('confirm-cancelled');
            expect(fileText(B, GLADE)).toBe(live);
            expect(await applyConflictChoices(pageB, { confirmOverwrite: true })).toBe('success');
            expect(JSON.parse(fileText(B, GLADE))).toEqual(JSON.parse(chosenText));
            expect(await historyOf(B, GLADE)).toContain(live);
        } finally {
            releaseStatus();
            await contexts[1].unroute('**/api/sync/v1/status', holdStatus);
            expect((await Promise.all(requests)).flatMap(result => result.error ? [result.error] : [])).toEqual([]);
        }
    });

    test('a stale conflict shows the current version and keeping it preserves the later edit', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        await editAfterConflict(pageB);
        expect(await listPopupConflicts(pageB)).toEqual([{ path: GLADE, stale: true }]);
        await expect(versionsOf(pageB, GLADE)).toHaveCount(3);
        await expect(conflictRow(pageB, GLADE).locator('.dw-version[data-v="current"] .dw-version-title')).toHaveText('Edited after conflict');
        await expect(conflictRow(pageB, GLADE).locator('.dw-version[data-v="current"] .dw-pilltag')).toHaveText('Active now');
        await expect(conflictRow(pageB, GLADE).locator('.dw-version:not([data-v="current"]) .dw-pilltag')).toHaveCount(0);
        expect((await readConflictDiff(pageB, GLADE, { index: 1 })).text).toContain('later B');
        await chooseConflictVersion(pageB, GLADE, 'current');
        expect(await applyConflictChoices(pageB)).toBe('success');
        expect(readUserFile(B, GLADE)).toContain('later B');
        await expect.poll(() => fileText(A, GLADE), { timeout: 60_000 }).toContain('later B');
    });

    test('choosing another version over a stale entry asks first and keeps the old version in history', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        const { pageB } = await conflictOnB(browser);
        await editAfterConflict(pageB);
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from A'));
        expect(await applyConflictChoices(pageB)).toBe('confirm-cancelled');
        expect(await listPopupConflicts(pageB)).toEqual([{ path: GLADE, stale: true }]);
        expect(readUserFile(B, GLADE)).toContain('later B');
        expect(await applyConflictChoices(pageB, { confirmOverwrite: true })).toBe('success');
        expect(readUserFile(B, GLADE)).toContain('from A');
        expect(readUserFile(B, GLADE)).not.toContain('later B');
        expect((await historyOf(B, GLADE)).some(text => text.includes('later B'))).toBe(true);
    });

    test('a conflict the other device resolves while the page is open is no longer offered', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageA, pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        expect(await listPopupConflicts(pageB)).toEqual([{ path: FERN, stale: false }, { path: GLADE, stale: false }]);
        await reloadAndAwait(pageA, A.baseURL);
        await waitForSyncPopup(pageA);
        await chooseConflictVersion(pageA, GLADE, await conflictChoiceShowing(pageA, GLADE, 'from A'));
        expect(await applyConflictChoices(pageA)).toBe('success');
        await expect.poll(() => pendingPaths(pageB), { timeout: 60_000 }).toEqual([FERN]);
        await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
        await expect(conflictRow(pageB, GLADE)).toHaveCount(0);
        await expect(conflictRow(pageB, FERN)).toHaveCount(1);
        await chooseConflictVersion(pageB, FERN, await conflictChoiceShowing(pageB, FERN, 'from B'));
        expect(await applyConflictChoices(pageB)).toBe('success');
        expect(await pendingPaths(pageB)).toEqual([]);
        expect(holdsOnly(B, 'from A', 'from B')).toBe(true);
        expect(readUserFile(B, FERN)).toContain('from B');
        expect(readUserFile(B, FERN)).not.toContain('from A');
        await expect.poll(() => fileText(A, FERN), { timeout: 60_000 }).not.toContain('from A');
        expect(readUserFile(A, FERN)).toContain('from B');
    });

    test('a choice resolved elsewhere before Apply gets its own notice while the other choices apply', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from B'));
        await chooseConflictVersion(pageB, FERN, await conflictChoiceShowing(pageB, FERN, 'from B'));
        const otherTab = await contexts[1].newPage();
        await awaitMainUI(otherTab, B.baseURL);
        await waitForSyncPopup(otherTab);
        await chooseConflictVersion(otherTab, GLADE, await conflictChoiceShowing(otherTab, GLADE, 'from A'));
        await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
        const checks = await statusChecks(pageB);
        expect(await applyConflictChoices(otherTab)).toBe('success');
        expect(await pendingPaths(pageB)).toEqual([FERN]);
        expect(await statusChecks(pageB)).toBe(checks);
        expect(await applyConflictChoices(pageB)).toBe('success');
        await expect(toastOf(pageB, ALREADY_HANDLED)).toBeVisible();
        await expect(conflictRow(pageB, FERN)).toHaveCount(0);
        expect(await pendingPaths(pageB)).toEqual([]);
        expect(holdsOnly(B, 'from A', 'from B')).toBe(true);
        expect(readUserFile(B, FERN)).toContain('from B');
    });

    test('a choice whose file changes on disk before Apply stays listed while the other choices apply', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        await chooseConflictVersion(pageB, GLADE, 'theirs');
        await chooseConflictVersion(pageB, FERN, 'theirs');
        const gladeEntry = await conflictEntry(pageB, GLADE);
        const gladeTheirs = await versionText(B, GLADE, gladeEntry.theirs);
        const outside = JSON.stringify({ entries: { 0: { uid: 999, displayIndex: 0, comment: 'Outside', content: 'edited outside Luker', key: [] } } });
        fs.writeFileSync(path.join(userRootOf(B), 'worlds', 'Fern Hollow.json'), outside);
        expect(await applyConflictChoices(pageB)).toBe('error');
        expect(await listPopupConflicts(pageB)).toEqual([{ path: FERN, stale: true }]);
        expect((await readConflictDiff(pageB, FERN, { index: 1 })).text).toContain('edited outside Luker');
        await expect(conflictRow(pageB, FERN).locator('.dw-version.on')).toHaveCount(0);
        const failed = syncPopup(pageB).locator('.dw-banner.error', { hasText: 'These choices could not be applied' });
        await expect(failed).toBeVisible();
        await expect(failed.locator('code')).toHaveText([FERN]);
        expect(readUserFile(B, FERN)).toBe(outside);
        expect(JSON.parse(readUserFile(B, GLADE))).toEqual(JSON.parse(gladeTheirs));
        expect(await pendingPaths(pageB)).toEqual([FERN]);
    });

    test('a conflict that arrives while a choice applies shows on the Sync issues page after it', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageA, pageB } = await conflictOnB(browser, ['Glade']);
        expect(await listPopupConflicts(pageB)).toEqual([{ path: GLADE, stale: false }]);
        await expect.poll(() => pendingPaths(pageA), { timeout: 60_000 }).toEqual([GLADE]);
        await reloadAndAwait(pageA, A.baseURL);
        await closeSyncPopup(pageA);
        await selectWorldBook(pageA, 'Fern Hollow');
        await addWorldEntry(pageA, { key: 'fern', content: 'from A: the ferns uncurl at dawn.' });
        await expect.poll(() => fileText(A, FERN), { timeout: 30_000 }).toContain('from A');
        fs.writeFileSync(path.join(userRootOf(B), ...FERN.split('/')), JSON.stringify({ entries: {}, note: 'from B: the ferns stay curled.' }));
        await waitForStatusChecks(pageB, await statusChecks(pageB) + 1);
        let releaseStatus;
        let capturedStatus;
        const statusBarrier = new Promise(resolve => { releaseStatus = resolve; });
        const statusCaptured = new Promise(resolve => { capturedStatus = resolve; });
        let heldStatus = false;
        await pageB.route('**/api/sync/v1/status', async route => {
            if (heldStatus || !route.request().headers()['x-csrf-token']) return route.continue();
            heldStatus = true;
            const response = await route.fetch();
            capturedStatus();
            await statusBarrier;
            await route.fulfill({ response });
        });
        await statusCaptured;
        const syncedSince = Date.now();
        await openLanSyncPanel(pageA);
        expect(await clickSyncNow(pageA, 'B device')).toBe('warning');
        await waitForBackgroundSync(pageB, { since: syncedSince });
        await expect.poll(() => pendingPaths(pageB), { timeout: 60_000 }).toEqual([FERN, GLADE]);
        expect(await listPopupConflicts(pageB)).toEqual([{ path: GLADE, stale: false }]);
        await chooseConflictVersion(pageB, GLADE, await conflictChoiceShowing(pageB, GLADE, 'from B'));
        let releaseResolve;
        let markResolveReached;
        const resolveReached = new Promise(resolve => { markResolveReached = resolve; });
        const resolveBarrier = new Promise(resolve => { releaseResolve = resolve; });
        await pageB.route('**/api/sync/v1/conflicts/resolve', async route => {
            const response = await route.fetch();
            markResolveReached();
            await resolveBarrier;
            await route.fulfill({ response });
        });
        const applied = applyConflictChoices(pageB);
        await resolveReached;
        const checksBeforeRelease = await statusChecks(pageB);
        releaseStatus();
        await waitForStatusChecks(pageB, checksBeforeRelease + 1);
        releaseResolve();
        expect(await applied).toBe('success');
        await pageB.unroute('**/api/sync/v1/conflicts/resolve');
        await waitForSyncPopup(pageB);
        await expect.poll(() => listPopupConflicts(pageB), { timeout: 60_000 }).toEqual([{ path: FERN, stale: false }]);
        await pageB.unroute('**/api/sync/v1/status');
    });

    test('bulk conflict selection picks this device or remote versions and skips stale files', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        seedWorld(A, GLADE);
        seedWorld(A, FERN);
        const { pageB } = await conflictOnB(browser, ['Glade', 'Fern Hollow']);
        await expect(syncPopup(pageB).locator('[data-act="choose-all"][data-role="local"]')).toBeVisible();
        await expect(syncPopup(pageB).locator('[data-act="choose-all"][data-role="remote"]')).toBeVisible();
        await syncPopup(pageB).locator('[data-act="choose-all"][data-role="remote"]').click();
        for (const rel of [GLADE, FERN]) {
            await expect(conflictRow(pageB, rel).locator('.dw-version[data-role="remote"]')).toHaveClass(/\bon\b/);
        }
        await syncPopup(pageB).locator('[data-act="choose-all"][data-role="local"]').click();
        for (const rel of [GLADE, FERN]) {
            await expect(conflictRow(pageB, rel).locator('.dw-version[data-role="local"]')).toHaveClass(/\bon\b/);
        }
        expect(await applyConflictChoices(pageB)).toBe('success');
        expect(holdsOnly(B, 'from B', 'from A')).toBe(true);
        expect(readUserFile(B, FERN)).toContain('from B');
        expect(readUserFile(B, FERN)).not.toContain('from A');
    });

    test('labels and paths from the other device render as text', async ({ browser, resources }, testInfo) => {
        await startPopupPair(resources, testInfo);
        const rawLabel = '<img src=x onerror="window.__syncXss = 1">\u0007\tFen  Watch';
        const label = normalizeDeviceLabel(rawLabel);
        expect(label).toBe('<img src=x onerror="window.__syncXss = 1"> Fen Watch');
        const world = 'worlds/<img src=y onerror="window.__syncXss = 2">.json';
        const worldFile = server => path.join(userRootOf(server), ...world.split('/'));
        const worldDocument = content => JSON.stringify({ entries: { 0: { uid: 1, displayIndex: 0, comment: '', content, key: ['lore'] } } });
        fs.writeFileSync(worldFile(A), worldDocument('base'));
        const { pageA, pageB } = await pairedPopupPages(browser, rawLabel);
        fs.writeFileSync(worldFile(A), worldDocument('edited on A'));
        fs.writeFileSync(worldFile(B), worldDocument('edited on B'));
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('warning');
        await waitForSyncPopup(pageB);
        await reloadAndAwait(pageA, A.baseURL);
        await waitForSyncPopup(pageA);
        for (const [page, localLabel, remoteLabel, localText, remoteText] of [
            [pageA, HOST_LABEL, label, 'edited on A', 'edited on B'],
            [pageB, label, HOST_LABEL, 'edited on B', 'edited on A'],
        ]) {
            expect(await listPopupConflicts(page)).toEqual([{ path: world, stale: false }]);
            await expect(syncPopup(page).locator('.dw-conflict-head b')).toHaveText(world);
            const localCard = await conflictChoiceShowing(page, world, localText);
            const remoteCard = await conflictChoiceShowing(page, world, remoteText);
            await expect(conflictRow(page, world).locator(`.dw-version[data-v="${localCard}"] .dw-version-title`)).toHaveText('This device\'s version');
            await expect(conflictRow(page, world).locator(`.dw-version[data-v="${localCard}"] .dw-version-meta`)).toContainText(localLabel);
            await expect(conflictRow(page, world).locator(`.dw-version[data-v="${remoteCard}"] .dw-version-title`)).toHaveText('Remote version');
            await expect(conflictRow(page, world).locator(`.dw-version[data-v="${remoteCard}"] .dw-version-meta`)).toContainText(`From ${remoteLabel}`);
            await expect(syncPopup(page).locator('img')).toHaveCount(0);
            expect(await page.evaluate(() => window.__syncXss)).toBeUndefined();
        }
    });
});

// ---------------------------------------------------------------------------
// 3. Chat conflicts, forks, and deleted/edited restoration notices
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — chat conflicts and forks', () => {
    test.describe.configure({ timeout: 240_000 });

    const LABELS = { A: 'Glade desk', B: 'Fen tablet' };
    const INTEGRITY = '7d6b3c9e-1f2a-4b5c-8d9e-0a1b2c3d4e5f';
    const header = { user_name: 'User', character_name: 'Seraphina', create_date: '2026-10-01@10h00m00s', chat_metadata: { integrity: INTEGRITY } };
    const messages = [
        { name: 'Seraphina', is_user: false, mes: 'Welcome back to the glade, traveler.', send_date: '2026-10-01@10h00m01s' },
        { name: 'User', is_user: true, mes: 'Which path leads to the spring?', send_date: '2026-10-01@10h00m02s' },
        { name: 'Seraphina', is_user: false, mes: 'Follow the birches; the path bends near the stones.', send_date: '2026-10-01@10h00m03s' },
    ];
    const jsonl = (head, lines) => [head, ...lines].map(line => JSON.stringify(line)).join('\n');
    const CHATS = ['Forest Path', 'River Ford'];

    let A;
    let B;
    let contexts = [];

    function seedForkServer(server) {
        const root = userRootOf(server);
        writeCharacterPng({ dataRoot: server.dataRoot, avatarFile: 'Seraphina.png', card: { name: 'Seraphina', first_mes: messages[0].mes } });
        fs.mkdirSync(path.join(root, 'chats', 'Seraphina'), { recursive: true });
        for (const chat of CHATS) {
            fs.writeFileSync(path.join(root, 'chats', 'Seraphina', `${chat}.jsonl`), jsonl(header, messages));
            fs.writeFileSync(path.join(root, 'chats', 'Seraphina', `${chat}.luker-state.memory_graph.json`), JSON.stringify({ nodes: [{ id: 'spring' }] }));
        }
        fs.mkdirSync(path.join(root, 'groups'), { recursive: true });
        fs.mkdirSync(path.join(root, 'group chats'), { recursive: true });
        fs.writeFileSync(path.join(root, 'groups', 'g1.json'), JSON.stringify({
            id: 'g1', name: 'Glade Watch', members: ['Seraphina.png'], avatar_url: '', allow_self_responses: false,
            activation_strategy: 1, generation_mode: 0, disabled_members: [], chat_metadata: {}, fav: false, chat_id: 'gc1', chats: ['gc1'], auto_mode_delay: 5,
        }, null, 4));
        fs.writeFileSync(path.join(root, 'group chats', 'gc1.jsonl'), jsonl({ user_name: 'unused', character_name: 'unused', chat_metadata: { integrity: INTEGRITY } }, messages));
    }

    async function setupForkPair(browser, resources, testInfo) {
        A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `fork-${testInfo.testId}-A` });
        B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `fork-${testInfo.testId}-B` });
        for (const server of [A, B]) seedForkServer(server);

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        contexts = [ctxA, ctxB];
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        await awaitMainUI(pageA, A.baseURL);
        await awaitMainUI(pageB, B.baseURL);
        const pairedSince = Date.now();
        await openLanSyncPanel(pageA);
        await setSyncDeviceLabel(pageA, LABELS.A);
        const link = await generatePairingLink(pageA, { label: 'B device', categories: ['characters', 'chats'] });
        await openLanSyncPanel(pageB);
        await setSyncDeviceLabel(pageB, LABELS.B);
        expect(await acceptPairingLink(pageB, link, { categories: ['characters', 'chats'], localLabel: 'A device' })).toBe('success');
        await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });
        await closeAllPopups(pageA);
        await openLanSyncPanel(pageA);
        await setSyncSchedule(pageA, { idleSeconds: 3600, pollSeconds: 3600 });
        await closeAllPopups(pageA);
        await closeAllPopups(pageB);
        await waitForBackgroundSync(pageA, { since: pairedSince });
        await waitForBackgroundSync(pageB, { since: pairedSince });
        await reloadAndAwait(pageA, A.baseURL);
        await reloadAndAwait(pageB, B.baseURL);
        return { pageA, pageB };
    }

    async function openGroup(page) {
        if (await page.locator('#rightNavDrawerIcon.closedIcon').count() > 0) await page.locator('#rightNavDrawerIcon').click();
        await page.locator('#rm_print_characters_block .group_select', { hasText: 'Glade Watch' }).click();
        await page.waitForFunction(() => window.Luker.getContext().getCurrentChatId() === 'gc1', null, { timeout: 30_000 });
        await closeAnyOpenTopSettingsDrawer(page);
    }

    async function deleteChatByName(page, server, name) {
        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        const row = page.locator('.select_chat_block_wrapper', {
            has: page.locator('.select_chat_block_filename', { hasText: new RegExp(`^\\s*${RegExp.escape(name)}(\\.jsonl)?\\s*$`) }),
        }).first();
        await row.locator('.PastChat_cross').click();
        const confirm = page.locator('dialog.popup[open]', { hasText: 'Delete the Chat File?' });
        await confirm.locator('.popup-button-ok').click();
        await expect.poll(() => readUserFile(server, `chats/Seraphina/${name}.jsonl`), { timeout: 30_000 }).toBeNull();
    }

    const readHeader = (server, rel) => JSON.parse(readUserFile(server, rel).split('\n')[0]);
    const cardBytes = server => fs.readFileSync(path.join(userRootOf(server), 'characters', 'Seraphina.png'));
    const otherSide = side => (side === 'A' ? 'B' : 'A');

    function forkOf(notice, dir, chat) {
        const branch = notice.path.slice(`${dir}/`.length, -'.jsonl'.length);
        const branched = Object.keys(LABELS).find(side => branch.startsWith(`${chat} - Sync conflict ${LABELS[side]} `));
        return { branch, branched, kept: otherSide(branched) };
    }

    async function commitNoticesOnMain(server, notices) {
        const id = backendIdOf(server);
        const gitdir = path.join(userRootOf(server), '.sync', id, 'repo.git');
        const parent = await shadowMain(server, id);
        const { commit } = await git.readCommit({ fs, gitdir, oid: parent });
        const root = (await git.readTree({ fs, gitdir, oid: commit.tree })).tree;
        const metaEntry = root.find(entry => entry.path === '.luker-sync');
        const meta = metaEntry ? (await git.readTree({ fs, gitdir, oid: metaEntry.oid })).tree.filter(entry => entry.path !== 'notices.json') : [];
        const blob = await git.writeBlob({ fs, gitdir, blob: Buffer.from(`${JSON.stringify(notices, null, 2)}\n`) });
        const metaTree = await git.writeTree({ fs, gitdir, tree: [...meta, { mode: '100644', path: 'notices.json', oid: blob, type: 'blob' }] });
        const tree = await git.writeTree({ fs, gitdir, tree: [...root.filter(entry => entry.path !== '.luker-sync'), { mode: '040000', path: '.luker-sync', oid: metaTree, type: 'tree' }] });
        const author = { name: 'Luker Sync', email: 'sync@luker.local' };
        await git.commit({ fs, gitdir, message: 'sync notice from an older version', author, tree, parent: [parent], ref: 'refs/heads/main' });
    }

    test.afterEach(async () => {
        for (const ctx of contexts) await ctx.close();
        contexts = [];
    });

    test('a character chat conflict saves the other version as a branch chat on both devices', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupForkPair(browser, resources, testInfo);
        const texts = { A: 'A: the path bends north at the birches.', B: 'B: the path bends south past the stones.' };
        for (const [page, server, side] of [[pageA, A, 'A'], [pageB, B, 'B']]) {
            await selectCharacterByName(page, 'Seraphina');
            await openChatByName(page, 'Forest Path');
            await editMessageViaUI(page, 2, texts[side]);
            await expect.poll(() => fileText(server, 'chats/Seraphina/Forest Path.jsonl'), { timeout: 30_000 }).toContain(texts[side]);
        }
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('success');
        await waitForSyncPopup(pageB);
        expect(await listPopupConflicts(pageB)).toEqual([]);
        const notices = await listPopupNotices(pageB);
        expect(notices).toHaveLength(1);
        const [notice] = notices;
        const { branch, branched, kept } = forkOf(notice, 'chats/Seraphina', 'Forest Path');
        expect(['A', 'B']).toContain(branched);
        expect(notice.text).toBe(`chats/Seraphina/Forest Path.jsonl was edited on two devices. The version from ${LABELS[branched]} was saved as the branch chat ${branch}.`);
        const mainText = readUserFile(B, 'chats/Seraphina/Forest Path.jsonl');
        const branchText = readUserFile(B, notice.path);
        expect(mainText).toContain(texts[kept]);
        expect(mainText).not.toContain(texts[branched]);
        expect(branchText).toContain(texts[branched]);
        expect(branchText).not.toContain(texts[kept]);
        const branchHeader = readHeader(B, notice.path);
        expect(branchHeader.chat_metadata.main_chat).toBe('Forest Path');
        expect(branchHeader.chat_metadata.integrity).not.toBe(INTEGRITY);
        expect(branchHeader.chat_metadata.integrity).not.toBe(readHeader(B, 'chats/Seraphina/Forest Path.jsonl').chat_metadata.integrity);
        expect(readUserFile(B, `chats/Seraphina/${branch}.luker-state.memory_graph.json`)).toBe(JSON.stringify({ nodes: [{ id: 'spring' }] }));
        await expect.poll(() => readUserFile(A, notice.path), { timeout: 60_000 }).toBe(branchText);
        await expect.poll(() => readUserFile(A, 'chats/Seraphina/Forest Path.jsonl'), { timeout: 60_000 }).toBe(mainText);
        await openBranchFromNotice(pageB, notice.path, branch);
        await expect(pageB.locator('.mes[mesid="2"] .mes_text')).toContainText(texts[branched]);
        await reloadAndAwait(pageB, B.baseURL);
        await waitForSyncPopup(pageB);
        await dismissNotice(pageB, notice.path);
        for (const [page, server] of [[pageA, A], [pageB, B]]) {
            await expect.poll(async () => {
                await reloadAndAwait(page, server.baseURL);
                await waitForStatusChecks(page, 1);
                return syncPopup(page).count();
            }, { timeout: 60_000 }).toBe(0);
        }
    });

    test('a group chat conflict adds the branch to the group on both devices', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupForkPair(browser, resources, testInfo);
        const texts = { A: 'A: the watch gathers at the north stones.', B: 'B: the watch waits by the spring.' };
        for (const [page, server, side] of [[pageA, A, 'A'], [pageB, B, 'B']]) {
            await openGroup(page);
            await editMessageViaUI(page, 2, texts[side]);
            await expect.poll(() => fileText(server, 'group chats/gc1.jsonl'), { timeout: 30_000 }).toContain(texts[side]);
        }
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('success');
        await waitForSyncPopup(pageB);
        expect(await listPopupConflicts(pageB)).toEqual([]);
        const notices = await listPopupNotices(pageB);
        expect(notices).toHaveLength(1);
        const [notice] = notices;
        const { branch, branched, kept } = forkOf(notice, 'group chats', 'gc1');
        expect(['A', 'B']).toContain(branched);
        expect(notice.text).toBe(`group chats/gc1.jsonl was edited on two devices. The version from ${LABELS[branched]} was saved as the branch chat ${branch}.`);
        expect(readUserFile(B, notice.path)).toContain(texts[branched]);
        expect(readUserFile(B, 'group chats/gc1.jsonl')).toContain(texts[kept]);
        expect(JSON.parse(readUserFile(B, 'groups/g1.json')).chats).toEqual(['gc1', branch]);
        await expect.poll(() => readUserFile(A, 'groups/g1.json'), { timeout: 60_000 }).toBe(readUserFile(B, 'groups/g1.json'));
        await reloadAndAwait(pageB, B.baseURL);
        await waitForSyncPopup(pageB);
        await openBranchFromNotice(pageB, notice.path, branch);
        await expect(pageB.locator('.mes[mesid="2"] .mes_text')).toContainText(texts[branched]);
    });

    test('a chat deleted on one device and edited on the other is restored with a notice naming both devices', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupForkPair(browser, resources, testInfo);
        const plan = { A: { edit: 'River Ford', remove: 'Forest Path' }, B: { edit: 'Forest Path', remove: 'River Ford' } };
        const texts = { A: 'A: the ford runs shallow at dawn.', B: 'B: the path bends south past the stones.' };
        for (const [page, server, side] of [[pageA, A, 'A'], [pageB, B, 'B']]) {
            await selectCharacterByName(page, 'Seraphina');
            await openChatByName(page, plan[side].edit);
            await editMessageViaUI(page, 2, texts[side]);
            await expect.poll(() => fileText(server, `chats/Seraphina/${plan[side].edit}.jsonl`), { timeout: 30_000 }).toContain(texts[side]);
            await deleteChatByName(page, server, plan[side].remove);
            await reloadAndAwait(page, server.baseURL);
        }
        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('success');
        await waitForSyncPopup(pageB);
        expect(await listPopupConflicts(pageB)).toEqual([]);
        expect(await listPopupNotices(pageB)).toEqual([
            { path: 'chats/Seraphina/Forest Path.jsonl', text: `Forest Path was deleted on ${LABELS.A} but kept on ${LABELS.B}, so it was restored.` },
            { path: 'chats/Seraphina/River Ford.jsonl', text: `River Ford was deleted on ${LABELS.B} but kept on ${LABELS.A}, so it was restored.` },
        ]);
        await expect(syncPopup(pageB).locator('[data-act="notice-open"]')).toHaveText(['Open chat', 'Open chat']);
        for (const server of [A, B]) {
            for (const side of ['A', 'B']) {
                await expect.poll(() => fileText(server, `chats/Seraphina/${plan[side].edit}.jsonl`), { timeout: 60_000 }).toContain(texts[side]);
            }
        }
        await expect.poll(() => Buffer.compare(cardBytes(A), cardBytes(B)), { timeout: 60_000 }).toBe(0);
        for (const side of ['A', 'B']) {
            await openBranchFromNotice(pageB, `chats/Seraphina/${plan[side].edit}.jsonl`, plan[side].edit);
            await expect(pageB.locator('.mes[mesid="2"] .mes_text')).toContainText(texts[side]);
            await reloadAndAwait(pageB, B.baseURL);
            await waitForSyncPopup(pageB);
        }
    });

    test('a restored notice from an older version without the deleting device names only the keeping device', async ({ browser, resources }, testInfo) => {
        const { pageB } = await setupForkPair(browser, resources, testInfo);
        const rel = 'chats/Seraphina/Forest Path.jsonl';
        const notices = { entries: { [rel]: { kind: 'restored', device: LABELS.A, createdAt: new Date().toISOString(), target: { kind: 'character', avatar: 'Seraphina.png', name: 'Forest Path' } } } };
        await commitNoticesOnMain(A, notices);

        await openLanSyncPanel(pageB);
        expect(await clickSyncNow(pageB, 'A device')).toBe('success');
        await waitForSyncPopup(pageB);
        const [notice, ...rest] = await listPopupNotices(pageB);
        expect(rest).toEqual([]);
        expect(notice).toEqual({ path: rel, text: `Forest Path was deleted on one device but kept on ${LABELS.A}, so it was restored.` });
        await expect(syncPopup(pageB).locator('[data-act="notice-open"]')).toHaveText('Open chat');
        await openBranchFromNotice(pageB, rel, 'Forest Path');
    });
});

// ---------------------------------------------------------------------------
// 4. Undo and change propagation
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — undo and change propagation', () => {
    test.describe.configure({ timeout: 5 * 60_000 });

    let A;
    let B;
    let contexts = [];

    async function setupUndoPair(browser, resources, testInfo, { idleA = 3600 } = {}) {
        A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `undo-${testInfo.testId}-A` });
        B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `undo-${testInfo.testId}-B` });
        for (const server of [A, B]) {
            writeCharacterPng({ dataRoot: server.dataRoot, avatarFile: 'Seraphina.png', card: { name: 'Seraphina', first_mes: 'Welcome back to the glade.' } });
            fs.mkdirSync(path.join(userRootOf(server), 'chats', 'Seraphina'), { recursive: true });
            fs.writeFileSync(path.join(userRootOf(server), 'chats', 'Seraphina', 'Moonlit Walk.jsonl'), [
                { user_name: 'User', character_name: 'Seraphina', create_date: '2026-10-01@10h00m00s', chat_metadata: { integrity: '1c9e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f' } },
                { name: 'Seraphina', is_user: false, mes: 'The moon is bright tonight.', send_date: '2026-10-01@10h00m01s' },
            ].map(line => JSON.stringify(line)).join('\n'));
        }
        await testInfo.attach('actual-server-argv', {
            body: JSON.stringify([A, B].map(server => ({ port: server.port, dataRoot: server.dataRoot, argv: server.execArgv }))),
            contentType: 'application/json',
        });

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        contexts = [ctxA, ctxB];
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();
        await awaitMainUI(pageA, A.baseURL);
        await awaitMainUI(pageB, B.baseURL);
        const categories = ['worlds', 'characters', 'chats', 'backgrounds'];
        const pairedSince = Date.now();
        await openLanSyncPanel(pageA);
        const link = await generatePairingLink(pageA, { label: 'B device', categories });
        await openLanSyncPanel(pageB);
        expect(await acceptPairingLink(pageB, link, { categories, localLabel: 'A device' })).toBe('success');
        await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });
        await closeAllPopups(pageA);
        await openLanSyncPanel(pageA);
        await setSyncSchedule(pageA, { idleSeconds: idleA, pollSeconds: 3600 });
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

    test('undo on B is a forward commit that A receives', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupUndoPair(browser, resources, testInfo);
        await createWorldBook(pageA, 'Starfall');
        const syncedSince = Date.now();
        await openLanSyncPanel(pageA);
        expect(await clickSyncNow(pageA, 'B device')).toBe('success');
        await expect.poll(() => readUserFile(B, 'worlds/Starfall.json') !== null, { timeout: 60_000 }).toBe(true);
        await waitForBackgroundSync(pageB, { since: syncedSince });
        await openLanSyncPanel(pageB);
        expect(await clickUndoLastSync(pageB, 'A device')).toBe('success');
        expect(readUserFile(B, 'worlds/Starfall.json')).toBeNull();
        await expect.poll(() => readUserFile(A, 'worlds/Starfall.json'), { timeout: 60_000 }).toBeNull();
        const id = backendIdOf(B);
        const gitdir = path.join(userRootOf(B), '.sync', id, 'repo.git');
        const log = await git.log({ fs, gitdir, ref: await shadowMain(B, id) });
        expect(log.some(entry => entry.commit.message.startsWith('undo sync sync-backup-'))).toBe(true);
    });

    test('undo with an offline peer reports an error instead of a success message', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupUndoPair(browser, resources, testInfo);
        await createWorldBook(pageA, 'Starfall');
        const since = Date.now();
        await openLanSyncPanel(pageA);
        expect(await clickSyncNow(pageA, 'B device')).toBe('success');
        await waitForBackgroundSync(pageB, { since });
        await A.stop();
        await openLanSyncPanel(pageB);
        expect(await clickUndoLastSync(pageB, 'A device')).toBe('error');
        await expect(syncFlash(pageB)).toHaveAttribute('data-flash', 'error');
        await expect(syncFlash(pageB).filter({ hasText: 'Undid the last sync' })).toHaveCount(0);
        expect(readUserFile(B, 'worlds/Starfall.json')).toBeNull();
    });

    test('all-kept Undo reports the retained DOM edit and consumes the matching undo point', async ({ browser, resources }, testInfo) => {
        const { pageA, pageB } = await setupUndoPair(browser, resources, testInfo);
        await createWorldBook(pageA, 'Retained Grove');
        const since = Date.now();
        await openLanSyncPanel(pageA);
        expect(await clickSyncNow(pageA, 'B device')).toBe('success');
        await waitForBackgroundSync(pageB, { since });
        await closeAllPopups(pageB);
        await pageB.reload();
        await awaitMainUI(pageB, B.baseURL);
        await selectWorldBook(pageB, 'Retained Grove');
        await addWorldEntry(pageB, { key: 'retained', content: 'Later complete retained edit' });
        await expect.poll(() => readUserFile(B, 'worlds/Retained Grove.json')).toContain('Later complete retained edit');
        const live = readUserFile(B, 'worlds/Retained Grove.json');
        await openLanSyncPanel(pageB);
        const response = pageB.waitForResponse(r => r.url().endsWith('/undo'));
        expect(await clickUndoLastSync(pageB, 'A device')).toBe('warning');
        expect(await (await response).json()).toMatchObject({ ok: true, committed: true, reverted: [], keptEdited: ['worlds/Retained Grove.json'], propagation: { ok: true } });
        await expect(syncFlash(pageB).filter({ hasText: 'were edited after the sync and kept their current version' })).toContainText('worlds/Retained Grove.json');
        expect(readUserFile(B, 'worlds/Retained Grove.json')).toBe(live);
        await expect.poll(() => readUserFile(A, 'worlds/Retained Grove.json'), { timeout: 60_000 }).toBe(live);
        const id = backendIdOf(B);
        const gitdir = path.join(userRootOf(B), '.sync', id, 'repo.git');
        const log = await git.log({ fs, gitdir, ref: await shadowMain(B, id) });
        const undo = log.find(({ commit }) => commit.message.startsWith('undo sync sync-backup-'));
        expect(undo).toBeTruthy();
        const parent = await git.readCommit({ fs, gitdir, oid: undo.commit.parent[0] });
        expect(undo.commit.tree).toBe(parent.commit.tree);
        expect((await git.listTags({ fs, gitdir })).filter(tag => tag.startsWith('sync-backup-'))).toEqual([]);
    });

    test('deletions and renames propagate', async ({ browser, resources }, testInfo) => {
        const { pageA } = await setupUndoPair(browser, resources, testInfo, { idleA: 2 });
        await createWorldBook(pageA, 'Fading Isle');
        await expect.poll(() => readUserFile(B, 'worlds/Fading Isle.json') !== null, { timeout: 60_000 }).toBe(true);
        await selectWorldBook(pageA, 'Fading Isle');
        await deleteSelectedWorldBook(pageA);
        await expect.poll(() => readUserFile(B, 'worlds/Fading Isle.json'), { timeout: 60_000 }).toBeNull();
        await selectCharacterByName(pageA, 'Seraphina');
        await openChatByName(pageA, 'Moonlit Walk');
        await renameCurrentChatViaUI(pageA, 'Moonlit Walk by the River');
        await expect.poll(() => [
            readUserFile(B, 'chats/Seraphina/Moonlit Walk.jsonl'),
            readUserFile(B, 'chats/Seraphina/Moonlit Walk by the River.jsonl') !== null,
        ], { timeout: 60_000 }).toEqual([null, true]);
    });

    test('a large background image round trips byte for byte', async ({ browser, resources }, testInfo) => {
        const { pageA } = await setupUndoPair(browser, resources, testInfo, { idleA: 2 });
        const tmp = (await resources.directory('undo-large-bg')).path;
        const file = path.join(tmp, 'starlit-glade.png');
        fs.writeFileSync(file, Buffer.concat([fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png')), crypto.randomBytes(8 * 1024 * 1024)]));
        await pageA.locator('#add_bg_button').setInputFiles(file);
        const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        const target = path.join(userRootOf(B), 'backgrounds', 'starlit-glade.png');
        await expect.poll(() => fs.existsSync(target) && sha(target) === sha(file), { timeout: 120_000 }).toBe(true);
    });
});
