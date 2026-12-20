// Real-browser, real-server verification of the demand-driven managed LAN
// protocol listener on default `listen: false` servers with zero config.yaml
// overrides. Covers pairing, route isolation, teardown, retryable vs expired
// pairing link errors, and LAN migration auto-teardown.

import { test, expect } from '../../harness/playwright.js';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { startServer } from '../../harness/server.js';
import { getLanAddressCandidates } from '../../../src/util.js';
import { awaitMainUI } from '../_lib/page.js';
import { accountWindow, answerWindowConfirm, formError, openAccountTab, pageHead } from '../_lib/account-window.js';
import {
    openLanSyncPanel,
    generatePairingLink,
    pairingLinkField,
    acceptPairingLink,
    clickForgetPeer,
    closeAllPopups,
    readUserFile,
    backendIdOf,
    listPeers,
} from '../_lib/sync.js';

let fileScope;

test.beforeAll(async ({ workerResources }, testInfo) => {
    fileScope = await workerResources.scenario(testInfo.file);
});

function requireTopAutoLanIp() {
    const candidate = getLanAddressCandidates().find(c => c.tier === 'lan' || c.tier === 'private');
    expect(candidate?.address, 'host requires a Tier 0/1 LAN IPv4 interface for managed LAN tests').toBeTruthy();
    return candidate.address;
}

function seedWorld(server, name, content) {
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

test.describe('Managed LAN protocol listener (listen: false)', () => {
    test('zero-config LAN pairing, protocol isolation, and teardown on removal', async ({ browser }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-pair-A' });
        const B = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-pair-B' });
        seedWorld(A, 'ManagedLanWorld', 'Synced over the demand-driven managed LAN listener.');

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

            // Managed listener exposes only sync protocol & migration transfer routes, never the web UI or admin API.
            const rootRes = await fetch(`${expectedBaseA}/`);
            expect(rootRes.status).toBe(404);
            const backendsRes = await fetch(`${expectedBaseA}/api/sync/v1/backends`);
            expect(backendsRes.status).toBe(404);
            const healthRes = await fetch(`${expectedBaseA}/api/sync/v1/health`);
            expect(healthRes.status).toBe(200);
            expect(await healthRes.json()).toMatchObject({ ok: true, protocol: 2 });

            // Switching address to loopback closes the managed listener and warns; switching back rebinds it.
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

    test('distinguishes retryable pairing errors from expired or used pairing codes in UI', async ({ browser }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-err-A' });
        const B = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-err-B' });
        const C = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-err-C' });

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

            // 1) Unreachable port preserves the link and does not report code expiry.
            const deadPort = await getUnusedPort(lanIp);
            const unreachableLink = withReplacedPairBase(validLink, `http://${lanIp}:${deadPort}`);
            await openLanSyncPanel(pageB);
            expect(await acceptPairingLink(pageB, unreachableLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('error');
            await expect(formError(pageB)).toContainText('Could not reach the other device');
            await expect(formError(pageB)).not.toContainText('pairing code is no longer valid');
            await expect(accountWindow(pageB).locator('[data-model="top.form.link"]')).toHaveValue(unreachableLink);

            // 2) Self-loopback link surfaces SELF_LOOPBACK_LINK and preserves the link.
            const selfLoopbackLink = withReplacedPairBase(validLink, B.baseURL);
            expect(await acceptPairingLink(pageB, selfLoopbackLink, { categories: ['worlds'], localLabel: 'A device' })).toBe('error');
            await expect(formError(pageB)).toContainText('points to this device\'s own local address');
            await expect(formError(pageB)).not.toContainText('pairing code is no longer valid');
            await expect(accountWindow(pageB).locator('[data-model="top.form.link"]')).toHaveValue(selfLoopbackLink);

            // 3) Original valid link succeeds on B, then C gets expired/used error and cleared input.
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

    test('zero-config LAN migration opens temporary managed listener and closes it after transfer', async ({ browser }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-mig-A' });
        const B = await startServer({ scope: fileScope, batchKey: 'sync', scenarioId: 'managed-mig-B' });
        seedWorld(A, 'MigratedWorld', 'Transferred over the temporary managed LAN migration listener.');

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

            // Switching migration address to loopback closes the temporary listener; switching back rebinds it.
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

            // After transfer completes, A automatically tears down the temporary migration listener.
            await expect.poll(() => healthState(expectedBaseA), { timeout: 10_000 }).toBe('closed');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });
});
