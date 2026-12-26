// LAN Sync pairing, multi-user handle policy, protocol v1/v2 migration, and managed LAN listener.

import { test, expect } from '../../harness/playwright.js';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import git from 'isomorphic-git';

import { startServer } from '../../harness/server.js';
import { getLanAddressCandidates } from '../../../src/util.js';
import { awaitMainUI, createUserViaAdminUI } from '../_lib/page.js';
import { accountWindow, answerWindowConfirm, formError, openAccountTab, pageHead } from '../_lib/account-window.js';
import { addWorldEntry, createWorldBook } from '../_lib/ui-worldinfo.js';
import {
    acceptPairingLink,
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
