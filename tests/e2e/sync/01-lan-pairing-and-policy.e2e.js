// LAN Sync pairing, multi-user handle policy, protocol v1/v2 migration, managed LAN listener, reverse callback, network policy, and paired maintenance.

import { test, expect } from '../../harness/playwright.js';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';

import { startServer } from '../../harness/server.js';
import { startHttpFixture } from '../../sync/_lib/network-fixtures.js';
import { getLanAddressCandidates } from '../../../src/util.js';
import { awaitMainUI, completeOnboarding, createUserViaAdminUI } from '../_lib/page.js';
import { accountWindow, answerWindowConfirm, formError, openAccountTab, pageHead } from '../_lib/account-window.js';
import { addWorldEntry, createWorldBook } from '../_lib/ui-worldinfo.js';
import { onboardS3Page, awaitS3Page } from '../_lib/sync-s3.js';
import {
    acceptPairingLink,
    backendCard,
    backendIdOf,
    clickForgetPeer,
    clickSyncNow,
    closeAllPopups,
    expectHandleMismatchToast,
    fillPairingForm,
    generatePairingLink,
    listPeers,
    loginAs,
    openLanSyncPanel,
    pairingLinkField,
    readUserFile,
    setSyncSchedule,
    shadowMain,
    syncFlash,
    userRootOf,
    waitForBackgroundSync,
} from '../_lib/sync.js';

const registryOf = server => JSON.parse(readUserFile(server, '.sync/state.json') || '{"backends":{}}');

function expectedPairedOrigin(server) {
    const topAuto = getLanAddressCandidates().find(c => c.tier === 'lan' || c.tier === 'private');
    return topAuto ? `http://${topAuto.address}:${server.port}` : server.baseURL.replace(/\/$/, '');
}

async function assertRestoredManagedListenerOnRestart(migratedBody, expectedOrigin) {
    const topAuto = getLanAddressCandidates().find(c => c.tier === 'lan' || c.tier === 'private');
    if (!topAuto) return;
    expect(migratedBody.lanListener).toMatchObject({ mode: 'managed', active: true });
    expect(migratedBody.lanListener.endpoints.map(ep => ep.url)).toContain(expectedOrigin);
    const healthResponse = await fetch(`${expectedOrigin}/api/sync/v1/health`);
    expect(healthResponse.status).toBe(200);
}

function installLegacyRegistry(server, id, entry, addressFields = {}) {
    const peer = { label: entry.label, categories: entry.categories, pairedAt: Date.parse(entry.createdAt), syncSecret: entry.lan.syncSecret, ...addressFields };
    fs.writeFileSync(path.join(userRootOf(server), '.sync', 'state.json'), JSON.stringify({ peers: { [id]: peer } }, null, 2), { mode: 0o600 });
    fs.rmSync(path.join(userRootOf(server), '.sync', id, 'snapshot-categories.json'), { force: true });
}

async function openDevice(browser, contexts, server) {
    const context = await browser.newContext();
    contexts.push(context);
    const page = await context.newPage();
    await awaitMainUI(page, server.baseURL);
    return page;
}

async function closeContexts(contexts) {
    await Promise.all(contexts.splice(0).map(context => context.close()));
}

async function writeLore(page, server, name, content) {
    await createWorldBook(page, name);
    await addWorldEntry(page, { key: 'glade', content });
    await expect.poll(() => readUserFile(server, `worlds/${name}.json`), { timeout: 30_000 }).toContain(content);
}

async function adminCreateUser(page, baseURL, { handle, name, password }) {
    await loginAs(page, baseURL, { handle: 'default-user', password: '' });
    await createUserViaAdminUI(page, { handle, name, password });
}

function requireTopAutoLanIp() {
    const candidate = getLanAddressCandidates().find(c => c.tier === 'lan' || c.tier === 'private');
    expect(candidate?.address, 'host requires a Tier 0/1 LAN IPv4 interface for managed LAN tests').toBeTruthy();
    return candidate.address;
}

function seedSimpleWorld(server, name, content) {
    const worldsDir = path.join(server.dataRoot, 'default-user', 'worlds');
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(
        path.join(worldsDir, `${name}.json`),
        JSON.stringify({ name, entries: { '0': { uid: 0, key: ['managed'], content } } }),
    );
}

async function getUnusedPort(host) {
    return await new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen({ host, port: 0 }, () => {
            const addr = probe.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            probe.close(err => (err ? reject(err) : resolve(port)));
        });
    });
}

function withReplacedPairBase(link, baseUrl) {
    const parsed = new URL(link.replace(/^luker-sync:\/\//i, 'http://'));
    parsed.searchParams.set('base', baseUrl);
    parsed.searchParams.delete('alt');
    return `luker-sync://pair/v1?${parsed.searchParams.toString()}`;
}

async function healthState(url) {
    try {
        const res = await fetch(`${url}/api/sync/v1/health`);
        return `open:${res.status}`;
    } catch {
        return 'closed';
    }
}

// ---------------------------------------------------------------------------
// 1. Multi-user pairing and handle-mismatch rejection
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — multi-user pairing and handle gate', () => {
    test('alice@A pairs with alice@B without credentials, seeded world lands on B, follow-up Sync now reuses the stored secret', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const ALICE_PASSWORD = 'alice-pass-7';
        const SEED_WORLD = 'multi-user-seeded';
        const SEED_WORLD_BODY = {
            name: SEED_WORLD,
            entries: {
                '0': {
                    uid: 0,
                    key: ['multi user seed'],
                    keysecondary: [],
                    comment: 'multi-user-pair-marker',
                    content: 'This world was seeded on A by alice. After the pair lands, alice on B should see it under her own handle.',
                    constant: true,
                    selective: true,
                    order: 100,
                    position: 0,
                    disable: false,
                    displayIndex: 0,
                    probability: 100,
                },
            },
        };

        const A = await startServer({
            scope: resources,
            batchKey: 'sync',
            scenarioId: 'multiuser-A',
            extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: true } },
        });
        const B = await startServer({
            scope: resources,
            batchKey: 'sync',
            scenarioId: 'multiuser-B',
            extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: true } },
        });

        for (const server of [A, B]) {
            const context = await browser.newContext();
            try {
                const page = await context.newPage();
                await adminCreateUser(page, server.baseURL, { handle: 'alice', name: 'Alice of Bryn', password: ALICE_PASSWORD });
            } finally {
                await context.close();
            }
        }

        const aliceWorldsA = path.join(A.dataRoot, 'alice', 'worlds');
        fs.mkdirSync(aliceWorldsA, { recursive: true });
        fs.writeFileSync(path.join(aliceWorldsA, `${SEED_WORLD}.json`), JSON.stringify(SEED_WORLD_BODY, null, 2));

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();

            await loginAs(pageA, A.baseURL, { handle: 'alice', password: ALICE_PASSWORD });
            await loginAs(pageB, B.baseURL, { handle: 'alice', password: ALICE_PASSWORD });

            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
            expect(link).toMatch(/^luker-sync:.*peer=alice%40/);
            expect(link).toMatch(/[?&]code=[a-f0-9]{64}/);

            await openLanSyncPanel(pageB);
            const acceptOutcome = await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A device' });
            expect(acceptOutcome).toBe('success');

            const expectedPath = path.join(B.dataRoot, 'alice', 'worlds', `${SEED_WORLD}.json`);
            await expect.poll(() => fs.existsSync(expectedPath), { timeout: 10_000 }).toBe(true);
            const onB = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
            expect(onB.name).toBe(SEED_WORLD);
            expect(onB.entries['0'].comment).toBe('multi-user-pair-marker');

            const bState = JSON.parse(fs.readFileSync(path.join(B.dataRoot, 'alice', '.sync', 'state.json'), 'utf8'));
            const peerEntry = Object.values(bState.backends).find(p => p.label === 'A device');
            expect(peerEntry).toBeTruthy();
            expect(peerEntry.lan.syncSecret).toMatch(/^[a-f0-9]{64}$/);
            expect(peerEntry.lan.peerAuth).toBeNull();

            const syncAgain = await clickSyncNow(pageB, 'A device');
            expect(syncAgain).toBe('success');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('UI pre-flight blocks cross-handle pair and bypassing the UI surfaces 412 HANDLE_MISMATCH', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const ALICE_PASSWORD = 'alice-pass-8';
        const BOB_PASSWORD = 'bob-pass-8';

        const A = await startServer({
            scope: resources,
            batchKey: 'sync',
            scenarioId: 'mismatch-A',
            extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: true } },
        });
        const B = await startServer({
            scope: resources,
            batchKey: 'sync',
            scenarioId: 'mismatch-B',
            extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: true } },
        });

        const adminCtxA = await browser.newContext();
        try {
            await adminCreateUser(await adminCtxA.newPage(), A.baseURL, { handle: 'alice', name: 'Alice of Bryn', password: ALICE_PASSWORD });
        } finally {
            await adminCtxA.close();
        }
        const adminCtxB = await browser.newContext();
        try {
            await adminCreateUser(await adminCtxB.newPage(), B.baseURL, { handle: 'bob', name: 'Bob of the South Span', password: BOB_PASSWORD });
        } finally {
            await adminCtxB.close();
        }

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();

            await loginAs(pageA, A.baseURL, { handle: 'alice', password: ALICE_PASSWORD });
            await loginAs(pageB, B.baseURL, { handle: 'bob', password: BOB_PASSWORD });

            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
            expect(link).toMatch(/peer=alice%40/);

            await openLanSyncPanel(pageB);
            await fillPairingForm(pageB, link, { categories: ['worlds'] });
            await accountWindow(pageB).locator('[data-act="pair-accept"]').click();
            await expectHandleMismatchToast(pageB, { expectedHandle: 'bob', gotHandle: 'alice' });

            const backendsA = await pageA.evaluate(async () => {
                const csrfResp = await fetch('/csrf-token', { credentials: 'same-origin' });
                const { token } = await csrfResp.json();
                const resp = await fetch('/api/sync/v1/backends', {
                    method: 'GET',
                    credentials: 'same-origin',
                    headers: { 'X-CSRF-Token': token },
                });
                return resp.json();
            });
            const peerIds = Object.keys(backendsA.backends || {});
            expect(peerIds.every(id => !id.startsWith('bob@')), `A's peers should not include bob@; got: ${peerIds.join(', ')}`).toBe(true);

            await pageB.route('**/api/sync/v1/pair/accept', route => route.continue({
                postData: JSON.stringify({ ...route.request().postDataJSON(), remotePeerId: 'alice@deadbeefdeadbeef' }),
            }));
            const forged = new URL(link.replace('luker-sync://', 'http://'));
            forged.searchParams.set('peer', 'bob@deadbeefdeadbeef');
            await accountWindow(pageB).locator('[data-model="top.form.link"]').fill(`luker-sync://pair/v1?${forged.searchParams}`);
            const rejected = pageB.waitForResponse(response => new URL(response.url()).pathname === '/api/sync/v1/pair/accept');
            await accountWindow(pageB).locator('[data-act="pair-accept"]').click();
            const actual = await rejected;
            const bypass = { status: actual.status(), body: await actual.json() };

            expect(bypass.status).toBe(412);
            expect(bypass.body.code).toBe('HANDLE_MISMATCH');
            expect(bypass.body.expectedHandle).toBe('bob');
            expect(bypass.body.gotHandle).toBe('alice');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Protocol version check and v1 registry migration
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — protocol check and v1 registry migration', () => {
    test('pairing with a protocol 1 peer shows the upgrade message without registering a backend', async ({ browser, resources }) => {
        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'proto1-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'proto1-B' });
        const contexts = [];
        const requests = [];
        const stub = http.createServer((req, res) => {
            requests.push(req.url);
            res.setHeader('Content-Type', 'application/json');
            res.end(req.url.startsWith('/api/sync/v1/health') ? '{"ok":true}' : '{}');
        });
        try {
            await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
            const pageA = await openDevice(browser, contexts, A);
            const pageB = await openDevice(browser, contexts, B);
            const before = registryOf(B).backends;
            expect(before).toEqual({});
            await openLanSyncPanel(pageA);
            const real = new URL((await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] })).replace('luker-sync://', 'http://'));
            real.searchParams.set('base', `http://127.0.0.1:${stub.address().port}`);
            real.searchParams.delete('alt');
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, `luker-sync://pair/v1?${real.searchParams.toString()}`, { categories: ['worlds'], localLabel: 'Old device' })).toBe('error');
            await expect(formError(pageB)).toContainText('The peer\'s Luker version is too old. Upgrade it and sync again.');
            expect(await listPeers(pageB)).toEqual([]);
            expect(registryOf(B).backends).toEqual(before);
            expect(requests).toEqual(['/api/sync/v1/health']);
        } finally {
            try {
                await closeContexts(contexts);
            } finally {
                await new Promise(resolve => stub.close(resolve));
            }
        }
    });

    test('a v1 registry retains its secrets and shadow history and syncs both ways without pairing again', async ({ browser, resources }) => {
        test.setTimeout(300_000);
        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'v1mig-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'v1mig-B' });
        const contexts = [];
        try {
            let pageA = await openDevice(browser, contexts, A);
            let pageB = await openDevice(browser, contexts, B);
            await writeLore(pageA, A, 'Glade Ledger', 'Seraphina keeps a ledger of the paths through the glade.');
            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
            await openLanSyncPanel(pageB);
            const pairedSince = Date.now();
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');
            await waitForBackgroundSync(pageA, { since: pairedSince });
            await waitForBackgroundSync(pageB, { since: pairedSince });
            const id = backendIdOf(B);
            expect(backendIdOf(A)).toBe(id);
            expect(readUserFile(B, 'worlds/Glade Ledger.json')).toBe(readUserFile(A, 'worlds/Glade Ledger.json'));

            await closeContexts(contexts);
            await Promise.all([A.stop(), B.stop()]);
            const expectedAOrigin = expectedPairedOrigin(A);
            const expectedBOrigin = expectedPairedOrigin(B);
            const originals = [];
            for (const server of [A, B]) {
                const entry = registryOf(server).backends[id];
                const head = await shadowMain(server, id);
                originals.push({ server, entry, head, baseURL: server.baseURL, dataRoot: server.dataRoot });
                expect(entry.lan.syncSecret).toMatch(/^[a-f0-9]{64}$/);
            }
            expect(originals[0].entry.lan.peerBaseUrl).toBe(expectedBOrigin);
            expect(originals[1].entry.lan.peerBaseUrl).toBe(expectedAOrigin);
            const bEntry = originals[1].entry;
            expect(bEntry.lastSync.at).toBeGreaterThan(pairedSince);
            expect(bEntry.lastSync.head).toBeTruthy();
            installLegacyRegistry(A, id, originals[0].entry);
            installLegacyRegistry(B, id, bEntry, { peerBaseUrl: bEntry.lan.peerBaseUrl, lastSyncAt: bEntry.lastSync.at, lastSyncedOid: bEntry.lastSync.head });
            expect(Object.keys(registryOf(A).peers[id]).sort()).toEqual(['label', 'categories', 'pairedAt', 'syncSecret'].sort());
            expect(Object.keys(registryOf(B).peers[id]).sort()).toEqual(['label', 'categories', 'pairedAt', 'syncSecret', 'peerBaseUrl', 'lastSyncAt', 'lastSyncedOid'].sort());
            for (const server of [A, B]) {
                expect(fs.existsSync(path.join(userRootOf(server), '.sync', id, 'snapshot-categories.json'))).toBe(false);
            }
            expect(originals[0].entry.lan.syncSecret).toBe(originals[1].entry.lan.syncSecret);
            await A.restart();
            const migrated = await fetch(`${A.baseURL}/api/sync/v1/backends`);
            expect(migrated.ok).toBe(true);
            const migratedBody = await migrated.json();
            await assertRestoredManagedListenerOnRestart(migratedBody, expectedAOrigin);
            expect(registryOf(A).backends[id].lan.peerBaseUrl).toBe('');
            expect(registryOf(A).backends[id].lastSync.at).toBeNull();
            const aSnapshot = JSON.parse(readUserFile(A, `.sync/${id}/snapshot-categories.json`));
            expect(aSnapshot.categories).toEqual(['worlds']);
            expect(aSnapshot.syncedAt.worlds).toBe(originals[0].head);
            pageA = await openDevice(browser, contexts, A);
            await openLanSyncPanel(pageA);
            await setSyncSchedule(pageA, { idleSeconds: 3600, pollSeconds: 3600 });
            const restartedSince = Date.now();
            await B.restart();
            for (const original of originals) {
                expect(original.server.baseURL).toBe(original.baseURL);
                expect(original.server.dataRoot).toBe(original.dataRoot);
            }
            pageB = await openDevice(browser, contexts, B);
            await waitForBackgroundSync(pageB, { since: restartedSince });
            expect(registryOf(A).backends[id].lan.peerBaseUrl).toBe(expectedBOrigin);
            expect(registryOf(B).backends[id].lan.peerBaseUrl).toBe(expectedAOrigin);
            for (const { server, head } of originals) {
                const snapshot = JSON.parse(readUserFile(server, `.sync/${id}/snapshot-categories.json`));
                expect(snapshot.categories).toEqual(['worlds']);
                expect((await git.readCommit({ fs, gitdir: path.join(userRootOf(server), '.sync', id, 'repo.git'), oid: head })).oid).toBe(head);
            }
            await openLanSyncPanel(pageB);
            await setSyncSchedule(pageB, { idleSeconds: 3600, pollSeconds: 3600 });

            await closeAllPopups(pageB);
            await writeLore(pageB, B, 'Birch Path', 'The birch path leads travelers back to Seraphina’s glade.');
            await openLanSyncPanel(pageB);
            const pushedSince = Date.now();
            expect(await clickSyncNow(pageB, 'A device')).toBe('success');
            await expect.poll(() => readUserFile(A, 'worlds/Birch Path.json'), { timeout: 60_000 }).toBe(readUserFile(B, 'worlds/Birch Path.json'));
            expect(registryOf(A).backends[id].lan.peerBaseUrl).toBe(expectedBOrigin);
            await waitForBackgroundSync(pageA, { since: pushedSince });
            await closeAllPopups(pageA);
            await writeLore(pageA, A, 'Moonlit Stones', 'Moonlight marks the stones beside Seraphina’s woodland home.');
            await openLanSyncPanel(pageA);
            expect(await clickSyncNow(pageA, 'B device')).toBe('success');
            await expect.poll(() => readUserFile(B, 'worlds/Moonlit Stones.json'), { timeout: 60_000 }).toBe(readUserFile(A, 'worlds/Moonlit Stones.json'));
            for (const { server, entry, head } of originals) {
                const registry = registryOf(server);
                expect(registry.version).toBe(2);
                expect(Object.keys(registry.backends)).toEqual([id]);
                expect(registry.backends[id].lan.syncSecret).toBe(entry.lan.syncSecret);
                expect(registry.backends[id].createdAt).toBe(entry.createdAt);
                expect(registry.backends[id].label).toBe(entry.label);
                const history = await git.log({ fs, gitdir: path.join(userRootOf(server), '.sync', id, 'repo.git'), ref: 'refs/heads/main' });
                expect(history.map(commit => commit.oid)).toContain(head);
                expect(readUserFile(server, 'worlds/Glade Ledger.json')).toContain('Seraphina keeps a ledger');
            }
        } finally {
            await closeContexts(contexts);
        }
    });
});

// ---------------------------------------------------------------------------
// 3. Demand-driven managed LAN protocol listener (listen: false)
// ---------------------------------------------------------------------------
test.describe.serial('Managed LAN protocol listener (listen: false)', () => {
    test('zero-config LAN pairing, protocol isolation, and teardown on removal', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-pair-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-pair-B' });
        seedSimpleWorld(A, 'ManagedLanWorld', 'Synced over the demand-driven managed LAN listener.');

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openLanSyncPanel(pageA);
            const link = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });
            const expectedBaseA = `http://${lanIp}:${A.port}`;
            const expectedBaseB = `http://${lanIp}:${B.port}`;
            expect(decodeURIComponent(link)).toContain(expectedBaseA);

            const bannerA = accountWindow(pageA).locator('.dw-banner[data-lan-listener="active"]');
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);

            expect((await fetch(`${expectedBaseA}/`)).status).toBe(404);
            expect((await fetch(`${expectedBaseA}/api/sync/v1/backends`)).status).toBe(404);
            const healthRes = await fetch(`${expectedBaseA}/api/sync/v1/health`);
            expect(healthRes.status).toBe(200);
            expect(await healthRes.json()).toMatchObject({ ok: true, protocol: 2 });

            const pairSelect = accountWindow(pageA).locator('select[data-act-change="pair-addr"]');
            await expect(pairSelect).toHaveValue(expectedBaseA);
            const pairLoopbackWarn = accountWindow(pageA).locator('.dw-banner.warning', { hasText: 'Only this device can reach this address' });
            await pairSelect.selectOption(A.baseURL);
            await expect(pairLoopbackWarn).toBeVisible();
            await expect(bannerA).toBeHidden();
            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('closed');
            expect(decodeURIComponent(await pairingLinkField(pageA).inputValue())).toContain(A.baseURL);

            await pairSelect.selectOption(expectedBaseA);
            await expect(pairLoopbackWarn).toBeHidden();
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);
            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('open:200');
            const reboundLink = await pairingLinkField(pageA).inputValue();
            expect(decodeURIComponent(reboundLink)).toContain(expectedBaseA);

            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, reboundLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');

            await expect.poll(() => readUserFile(B, 'worlds/ManagedLanWorld.json'), { timeout: 15_000 }).toContain('ManagedLanWorld');

            const id = backendIdOf(B);
            await expect.poll(
                () => JSON.parse(readUserFile(A, '.sync/state.json')).backends[id]?.lan?.peerBaseUrl,
                { timeout: 15_000 },
            ).toBe(expectedBaseB);
            expect(JSON.parse(readUserFile(B, '.sync/state.json')).backends[id]?.lan?.peerBaseUrl).toBe(expectedBaseA);

            const bannerB = accountWindow(pageB).locator('.dw-banner[data-lan-listener="active"]');
            await expect(bannerB).toBeVisible();
            await expect(bannerB).toContainText(`${lanIp}:${B.port}`);

            await closeAllPopups(pageA);
            await openLanSyncPanel(pageA);
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);

            await clickForgetPeer(pageA, 'B device');
            await clickForgetPeer(pageB, 'A device');
            await expect(bannerA).toHaveCount(0);
            await expect(bannerB).toHaveCount(0);

            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('closed');
            await expect.poll(() => healthState(expectedBaseB), { timeout: 10_000 }).toBe('closed');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('distinguishes retryable pairing errors from expired or used pairing codes in UI', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-err-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-err-B' });
        const C = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-err-C' });

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        const ctxC = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            const pageC = await ctxC.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);
            await awaitMainUI(pageC, C.baseURL);

            await openLanSyncPanel(pageA);
            const validLink = await generatePairingLink(pageA, { label: 'B device', categories: ['worlds'] });

            const deadPort = await getUnusedPort(lanIp);
            const unreachableLink = withReplacedPairBase(validLink, `http://${lanIp}:${deadPort}`);
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, unreachableLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('error');
            await expect(formError(pageB)).toContainText('Could not reach the other device');
            await expect(formError(pageB)).not.toContainText('pairing code is no longer valid');
            await expect(accountWindow(pageB).locator('[data-model="top.form.link"]')).toHaveValue(unreachableLink);

            const selfLoopbackLink = withReplacedPairBase(validLink, B.baseURL);
            expect(await acceptPairingLink(pageB, selfLoopbackLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('error');
            await expect(formError(pageB)).toContainText('points to this device\'s own local address');
            await expect(formError(pageB)).not.toContainText('pairing code is no longer valid');
            await expect(accountWindow(pageB).locator('[data-model="top.form.link"]')).toHaveValue(selfLoopbackLink);

            expect(await acceptPairingLink(pageB, validLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('success');
            expect(await listPeers(pageB)).toEqual([{ label: 'A device' }]);

            await openLanSyncPanel(pageC);
            expect(await acceptPairingLink(pageC, validLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('error');
            await expect(formError(pageC)).toContainText('pairing code has expired or was already used');
            await expect(accountWindow(pageC).locator('[data-model="top.form.link"]')).toHaveValue('');
        } finally {
            await ctxA.close();
            await ctxB.close();
            await ctxC.close();
        }
    });

    test('zero-config LAN migration opens temporary managed listener and closes it after transfer', async ({ browser, resources }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-mig-A' });
        const B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'managed-mig-B' });
        seedSimpleWorld(A, 'MigratedWorld', 'Transferred over the temporary managed LAN migration listener.');

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openAccountTab(pageA, 'migrate');
            await accountWindow(pageA).locator('[data-act="push"][data-view="migrateOut"]').click();
            await expect(pageHead(pageA)).toHaveAttribute('data-view', 'migrateOut');
            await accountWindow(pageA).locator('[data-act="migrate-link"]').click();

            const linkInput = accountWindow(pageA).locator('.dw-linkbox input[readonly]');
            await linkInput.waitFor({ state: 'visible', timeout: 15_000 });
            const migrationLink = await linkInput.inputValue();
            const expectedBaseA = `http://${lanIp}:${A.port}`;
            expect(migrationLink.startsWith(`${expectedBaseA}/api/users/transfer/backup/`)).toBe(true);

            const bannerA = accountWindow(pageA).locator('.dw-banner[data-lan-listener="active"]');
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);
            expect((await fetch(`${expectedBaseA}/`)).status).toBe(404);
            expect((await fetch(`${expectedBaseA}/api/sync/v1/health`)).status).toBe(200);

            const migrateSelect = accountWindow(pageA).locator('select[data-act-change="migrate-addr"]');
            await expect(migrateSelect).toHaveValue(expectedBaseA);
            const migrateLoopbackWarn = accountWindow(pageA).locator('.dw-banner.warning', { hasText: 'Only this device can reach this address' });
            await migrateSelect.selectOption(A.baseURL);
            await expect(migrateLoopbackWarn).toBeVisible();
            await expect(bannerA).toBeHidden();
            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('closed');
            expect((await linkInput.inputValue()).startsWith(`${A.baseURL}/api/users/transfer/backup/`)).toBe(true);

            await migrateSelect.selectOption(expectedBaseA);
            await expect(migrateLoopbackWarn).toBeHidden();
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);
            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('open:200');
            const reboundMigrationLink = await linkInput.inputValue();
            expect(reboundMigrationLink.startsWith(`${expectedBaseA}/api/users/transfer/backup/`)).toBe(true);

            await openAccountTab(pageB, 'migrate');
            await accountWindow(pageB).locator('[data-act="push"][data-view="migrateIn"]').click();
            await expect(pageHead(pageB)).toHaveAttribute('data-view', 'migrateIn');
            await accountWindow(pageB).locator('[data-model="migrate.inLink"]').fill(reboundMigrationLink);
            const importDone = pageB.waitForResponse(
                r => r.url().endsWith('/api/users/lan-migration/import') && r.request().method() === 'POST',
                { timeout: 60_000 },
            );
            await accountWindow(pageB).locator('[data-act="migrate-go"]').click();
            await answerWindowConfirm(pageB);
            expect((await importDone).ok()).toBe(true);

            await expect(accountWindow(pageB).locator('.dw-banner', { hasText: 'Migration complete' })).toBeVisible({ timeout: 10_000 });
            await expect.poll(() => readUserFile(B, 'worlds/MigratedWorld.json'), { timeout: 15_000 }).toContain('MigratedWorld');

            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('closed');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });
});

// ---------------------------------------------------------------------------
// 4. Reverse callback, loopback/nonadmin policy, and paired maintenance
// ---------------------------------------------------------------------------
test.describe.serial('LAN Sync — reverse callback, network policy, and paired maintenance', () => {
    test('a failed LAN reverse callback keeps the pairing code usable after an IP whitelist fix', async ({ browser, resources }) => {
        test.setTimeout(180000);
        const interfaces = os.networkInterfaces();
        const topLan = getLanAddressCandidates(interfaces).find(c => c.tier === 'lan' || c.tier === 'private');
        const address = topLan?.address ?? Object.values(interfaces).flat().find(x => x.family === 'IPv4' && !x.internal)?.address;
        expect(address, JSON.stringify(interfaces)).toBeTruthy();
        let A, B, reverseProxy;
        const contextA = await browser.newContext();
        const contextB = await browser.newContext();
        try {
            A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'callback-A', extraConfig: { listen: true, securityOverride: true, whitelistMode: false } });
            // Bind B on IPv6 only so an IPv4 reverse proxy can sit on address:B.port
            // and inject X-Forwarded-For, exercising the non-bypassed proxy 403 path.
            B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: 'callback-B', extraConfig: { listen: true, securityOverride: true, protocol: { ipv4: false, ipv6: true }, listenAddress: { ipv6: '[::]' }, whitelistMode: true, whitelist: ['127.0.0.1', '::1'], enableForwardedWhitelist: true } });
            reverseProxy = http.createServer((req, res) => {
                const upstream = http.request({
                    hostname: '::1',
                    port: B.port,
                    path: req.url,
                    method: req.method,
                    headers: { ...req.headers, 'x-forwarded-for': '203.0.113.10' },
                }, (upstreamRes) => {
                    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
                    upstreamRes.pipe(res);
                });
                upstream.on('error', (err) => {
                    if (!res.headersSent) res.writeHead(502);
                    res.end(err.message);
                });
                req.pipe(upstream);
            });
            await new Promise((resolve, reject) => {
                reverseProxy.once('error', reject);
                reverseProxy.listen(B.port, address, resolve);
            });
            const pageA = await contextA.newPage();
            const pageB = await contextB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);
            await openLanSyncPanel(pageA);
            await generatePairingLink(pageA, { label: 'B callback', categories: ['worlds'] });
            await accountWindow(pageA).locator('select[data-act-change="pair-addr"]').selectOption(`http://${address}:${A.port}`);
            const link = await pairingLinkField(pageA).inputValue();
            expect(decodeURIComponent(link)).toContain(`http://${address}:${A.port}`);
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A callback' })).toBe('error');
            await expect(formError(pageB)).toContainText('IP whitelist');
            await expect(formError(pageB)).toContainText('HTTP 403');
            await expect(formError(pageB)).not.toContainText('pairing code is no longer valid');
            await expect(accountWindow(pageB).locator('[data-model="top.form.link"]')).toHaveValue(link);
            await expect(syncFlash(pageB)).toHaveCount(0);
            expect(await listPeers(pageB)).toEqual([]);
            const statePath = path.join(B.dataRoot, 'default-user', '.sync', 'state.json');
            if (fs.existsSync(statePath)) expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).backends).toEqual({});
            await B.restart({ extraConfig: { listen: true, securityOverride: true, whitelistMode: false } });
            await pageB.reload();
            await pageB.waitForFunction(() => !document.getElementById('preloader'));
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A callback' })).toBe('success');
            expect(await listPeers(pageB)).toEqual([{ label: 'A callback' }]);
        } finally {
            if (reverseProxy) await new Promise(resolve => reverseProxy.close(resolve));
            await contextA.close();
            await contextB.close();
        }
    });

    for (const enableUserAccounts of [false, true]) {
        test(`local loopback pairing works with user accounts ${enableUserAccounts}`, async ({ browser, resources }) => {
            test.setTimeout(180000);
            let A, B;
            const contextA = await browser.newContext();
            const contextB = await browser.newContext();
            try {
                A = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `local-${enableUserAccounts}-A`, extraConfig: { enableUserAccounts } });
                B = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `local-${enableUserAccounts}-B`, extraConfig: { enableUserAccounts } });
                const pageA = await contextA.newPage();
                const pageB = await contextB.newPage();
                if (enableUserAccounts) {
                    await loginAs(pageA, A.baseURL, { handle: 'default-user', password: '' });
                    await loginAs(pageB, B.baseURL, { handle: 'default-user', password: '' });
                } else {
                    await awaitMainUI(pageA, A.baseURL);
                    await awaitMainUI(pageB, B.baseURL);
                }
                await openLanSyncPanel(pageA);
                const link = await generatePairingLink(pageA, { label: 'B local', categories: ['worlds'] });
                await openLanSyncPanel(pageB);
                expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A local' })).toBe('success');
            } finally {
                await contextA.close();
                await contextB.close();
            }
        });
    }

    test('nonadmin default policy refuses pairing and the administrator switch permits the same code', async ({ browser, resources }) => {
        test.setTimeout(240000);
        let A, B;
        const contexts = [];
        try {
            for (const side of ['A', 'B']) {
                const server = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `policy-${side}`, extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: side === 'A' } } });
                if (side === 'A') A = server;
                else B = server;
                const admin = await browser.newContext();
                contexts.push(admin);
                const page = await admin.newPage();
                await loginAs(page, server.baseURL, { handle: 'default-user', password: '' });
                await createUserViaAdminUI(page, { handle: 'alice', name: 'Alice', password: 'policy-password' });
                await admin.close();
            }
            const ctxA = await browser.newContext();
            const ctxB = await browser.newContext();
            contexts.push(ctxA, ctxB);
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            for (const [page, server] of [[pageA, A], [pageB, B]]) {
                await loginAs(page, server.baseURL, { handle: 'alice', password: 'policy-password' });
                await completeOnboarding(page);
                await openLanSyncPanel(page);
            }
            const link = await generatePairingLink(pageA, { label: 'B policy', categories: ['worlds'] });
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A policy' })).toBe('error');
            await expect(formError(pageB)).toContainText('private addresses');
            expect(await listPeers(pageB)).toEqual([]);
            await B.restart({ extraConfig: { sync: { allowPrivateAddressesForUsers: true } } });
            await pageB.reload();
            await pageB.waitForFunction(() => !document.getElementById('preloader'));
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, link, { categories: ['worlds'], localLabel: 'A policy' })).toBe('success');
        } finally {
            for (const context of contexts) await context.close();
        }
    });

    test('paired maintenance rejects symmetric offers with 409 and a later DOM Sync now converges', async ({ browser, resources }) => {
        // Budget covers two real server boots, browser pairing and transport barriers.
        test.setTimeout(240_000);
        const contexts = [];
        const servers = [];
        const proxies = [];
        let holdOffers = false;
        const offerGates = [0, 1].map(() => {
            let enter, release;
            return {
                reached: new Promise(r => { enter = r; }),
                released: new Promise(r => { release = r; }),
                enter: () => enter(),
                release: () => release(),
            };
        });
        const owned = [];
        const failures = [];
        try {
            for (const [index, side] of ['A', 'B'].entries()) {
                const server = await startServer({ scope: resources, batchKey: 'sync', scenarioId: `maintenance-${side}`, onboarding: true });
                servers.push(server);
                const proxy = await startHttpFixture(async (req, res) => {
                    if (holdOffers && req.method === 'POST' && req.url.endsWith('/api/sync/v1/session/offer')) {
                        offerGates[index].enter();
                        await offerGates[index].released;
                    }
                    const upstream = http.request(`${server.baseURL}${req.url}`, { method: req.method, headers: req.headers }, response => {
                        res.writeHead(response.statusCode, response.headers);
                        response.pipe(res);
                    });
                    upstream.on('error', err => res.destroy(err));
                    req.pipe(upstream);
                });
                proxies.push(proxy);
            }
            const pages = [];
            for (const server of servers) {
                const context = await browser.newContext(); contexts.push(context);
                const page = await context.newPage(); pages.push(page); await onboardS3Page(page, server.baseURL);
            }
            const [a, b] = pages;
            const since = Date.now();
            await openLanSyncPanel(a);
            const rawLink = await generatePairingLink(a, { label: 'B maintenance', categories: ['worlds'] });
            const linkToA = new URL(rawLink);
            linkToA.searchParams.set('base', proxies[0].url);
            linkToA.searchParams.delete('alt');
            await openLanSyncPanel(b);
            // Stored outgoing HTTP credentials expose the real "Clear saved account" menu entry.
            expect(await acceptPairingLink(b, linkToA.toString(), { categories: ['worlds'], localLabel: 'A maintenance', peerAuth: { username: 'fixture-user', password: 'fixture-password' } })).toBe('success');
            await waitForBackgroundSync(a, { since }); await waitForBackgroundSync(b, { since });
            // Paste an existing paired identity with B's proxy address. Authentication uses the
            // stored sync secret; no pairing code or registry edit is needed.
            const reverseLink = new URL(rawLink); reverseLink.searchParams.set('base', proxies[1].url); reverseLink.searchParams.delete('alt'); reverseLink.searchParams.delete('code');
            expect(await acceptPairingLink(a, reverseLink.toString(), { categories: ['worlds'], localLabel: 'B maintenance', peerAuth: { username: 'fixture-user', password: 'fixture-password' } })).toBe('success');
            for (const page of pages) await setSyncSchedule(page, { idleSeconds: 3600, pollSeconds: 3600 });
            for (const page of pages) await closeAllPopups(page);
            await createWorldBook(a, 'Maintenance North'); await createWorldBook(b, 'Maintenance South');
            for (const page of pages) await openLanSyncPanel(page);
            const rows = pages.map((page, i) => backendCard(page, i ? 'A maintenance' : 'B maintenance'));
            // The tab owning a pending Sync intentionally locks its backend card.
            // Finish independent callers' startup before holding their real offers.
            const maintenancePages = [];
            for (const [index, server] of servers.entries()) {
                const control = await contexts[index].newPage();
                await control.goto(server.baseURL); await awaitS3Page(control);
                await openLanSyncPanel(control); maintenancePages.push(control);
            }
            const maintenanceRows = maintenancePages.map((page, i) => backendCard(page, i ? 'A maintenance' : 'B maintenance'));
            holdOffers = true;
            const responses = pages.map(page => page.waitForResponse(r => /\/backends\/[^/]+\/sync$/.test(new URL(r.url()).pathname)));
            owned.push(Promise.allSettled(responses));
            await Promise.all(rows.map(row => row.locator('[data-act="sync-now"]').click()));
            await Promise.all(offerGates.map(gate => gate.reached));
            holdOffers = false;
            for (const row of rows) await expect(row).toHaveClass(/\blocked\b/);
            for (const row of maintenanceRows) await expect(row).not.toHaveClass(/\blocked\b/);
            const settings = maintenancePages.map(page => page.waitForResponse(r => r.request().method() === 'DELETE' && new URL(r.url()).pathname.endsWith('/auth')));
            const requests = maintenancePages.map(page => page.waitForRequest(r => r.method() === 'DELETE' && new URL(r.url()).pathname.endsWith('/auth')));
            owned.push(Promise.allSettled([...settings, ...requests]));
            await Promise.all(maintenanceRows.map(async row => {
                await row.locator('[data-act="menu"]').click();
                await row.locator('.dw-menu [data-act="clear-auth"]').click();
            }));
            await Promise.all(requests);
            for (const gate of offerGates) gate.release();
            for (const response of await Promise.all(responses)) {
                expect(response.status()).toBe(409); expect(await response.json()).toMatchObject({ ok: false, code: 'SYNC_BACKEND_MAINTENANCE' });
            }
            for (const response of await Promise.all(settings)) expect(response.status()).toBe(200);
            for (const page of pages) await expect(syncFlash(page)).toHaveAttribute('data-flash', 'error');
            for (const row of rows) {
                await expect(row).not.toHaveClass(/\blocked\b/);
                await row.locator('[data-act="menu"]').click();
                await expect(row.locator('.dw-menu')).toBeVisible();
                await expect(row.locator('.dw-menu [data-act="clear-auth"]')).toHaveCount(0);
                await row.locator('[data-act="menu"]').click();
            }
            expect(await clickSyncNow(a, 'B maintenance')).toBe('success');
            expect(await clickSyncNow(b, 'A maintenance')).toBe('success');
            await expect.poll(() => readUserFile(servers[0], 'worlds/Maintenance South.json')).not.toBeNull();
            await expect.poll(() => readUserFile(servers[1], 'worlds/Maintenance North.json')).not.toBeNull();
        } catch (error) {
            failures.push(error);
        } finally {
            holdOffers = false;
            for (const gate of offerGates) gate.release();
            await Promise.allSettled(proxies.map(p => p.close()));
            const closed = await Promise.allSettled(contexts.map(context => context.close()));
            await Promise.all(owned);
            failures.push(...closed.filter(result => result.status === 'rejected').map(result => result.reason));
        }
        // eslint-disable-next-line playwright/no-conditional-in-test -- Preserve real verification and cleanup errors after every owned resource settles.
        if (failures.length) throw new AggregateError(failures, 'Paired maintenance verification or cleanup failed', { cause: failures[0] });
    });
});
