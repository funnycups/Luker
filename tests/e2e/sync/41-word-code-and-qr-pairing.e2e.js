// Real-browser, real-server E2E coverage for word-code and QR code LAN pairing,
// config-resilient managed listening, direct private-LAN whitelist bypass, and
// honest sender-side pairing diagnostics.

import { test, expect } from '../../harness/playwright.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { currentScopeForResources } from '../../harness/storage-scope.js';
import { startServer } from '../../harness/server.js';
import { getLanAddressCandidates } from '../../../src/util.js';
import { awaitMainUI, createUserViaAdminUI } from '../_lib/page.js';
import { accountWindow, pageHead } from '../_lib/account-window.js';
import {
    openLanSyncPanel,
    openAddBackend,
    selectCategories,
    loginAs,
    clickSyncNow,
    listPeers,
    readUserFile,
    backendIdOf,
} from '../_lib/sync.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SAMPLE_AVATAR_PATH = path.join(REPO_ROOT, 'default/content/default_Seraphina.png');
const CHAR_FILE = 'WordPairHero.png';
const CHAT_REL = 'chats/WordPairHero/pair-chat.jsonl';
const WORLD_NAME = 'WordPairWorld';

function requireTopAutoLanIp() {
    const candidate = getLanAddressCandidates().find(c => c.tier === 'lan' || c.tier === 'private');
    expect(candidate?.address, 'host requires a Tier 0/1 LAN IPv4 interface for LAN pairing E2E tests').toBeTruthy();
    return candidate.address;
}

function seedCharacterAndChat(server, { marker }) {
    const charsDir = path.join(server.dataRoot, 'default-user', 'characters');
    const chatDir = path.join(server.dataRoot, 'default-user', 'chats', 'WordPairHero');
    fs.mkdirSync(charsDir, { recursive: true });
    fs.mkdirSync(chatDir, { recursive: true });
    fs.copyFileSync(SAMPLE_AVATAR_PATH, path.join(charsDir, CHAR_FILE));
    const lines = [
        JSON.stringify({ user_name: 'User', character_name: 'WordPairHero', create_date: '2026-12-19 @00h 00m 00s' }),
        JSON.stringify({ name: 'WordPairHero', is_user: false, mes: marker }),
    ];
    fs.writeFileSync(path.join(chatDir, 'pair-chat.jsonl'), `${lines.join('\n')}\n`);
}

function seedWorld(server, name, content) {
    const worldsDir = path.join(server.dataRoot, 'default-user', 'worlds');
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.writeFileSync(
        path.join(worldsDir, `${name}.json`),
        JSON.stringify({ name, entries: { '0': { uid: 0, key: ['pair'], content } } }),
    );
}

function readRegistry(server, handle = 'default-user') {
    const statePath = path.join(server.dataRoot, handle, '.sync', 'state.json');
    if (!fs.existsSync(statePath)) return { backends: {} };
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

async function waitForSyncFlash(page, timeoutMs = 30_000) {
    const outcome = await page.waitForFunction(() => {
        const win = document.querySelector('dialog.dw-layer[open] .dw-win');
        if (!win) return null;
        if (win.querySelector('.dw-err')) return 'error';
        return win.querySelector('[data-flash]')?.dataset.flash || null;
    }, null, { timeout: timeoutMs });
    return await outcome.jsonValue();
}

async function startPairingSession(page, { categories, label = '' }) {
    await openAddBackend(page, 'pairNew');
    const win = accountWindow(page);
    if (label) {
        await win.locator('[data-model="top.label"]').fill(label);
    } else {
        await expect(win.locator('[data-model="top.label"]')).toHaveValue('');
    }
    await selectCategories(win, categories, 'pairNew');
    await win.locator('[data-act="pair-gen"]').click();
}

async function readRenderedQrAndWords(page) {
    const win = accountWindow(page);
    await expect(win.locator('[data-pair-status="ready"]')).toBeVisible({ timeout: 15_000 });
    const qrSvg = win.locator('[data-qr-slot] > svg[role="img"]');
    await expect(qrSvg).toBeVisible({ timeout: 15_000 });
    const pills = win.locator('.dw-word-pills .dw-word-pill');
    const count = await pills.count();
    expect([5, 6, 7, 8]).toContain(count);
    const wordCode = (await pills.allTextContents()).map(w => w.trim()).filter(Boolean).join('-');
    expect(wordCode.split('-')).toHaveLength(count);
    // On `ready`, the address dropdown and full link stay tucked inside collapsed Advanced details.
    await expect(win.locator('select[data-act-change="pair-addr"]')).toBeHidden();
    await expect(win.locator('.dw-linkbox input[readonly]')).toBeHidden();
    return wordCode;
}

test.describe('LAN Sync — word-code and QR code pairing', () => {
    test('word-code pairing with blank optional names syncs character, chat, auto-labels, and follow-up edits', async ({ browser }) => {
        test.setTimeout(180_000);
        requireTopAutoLanIp();

        const A = await startServer({ scope: currentScopeForResources(), batchKey: 'sync', scenarioId: 'word-pair-A' });
        const B = await startServer({ scope: currentScopeForResources(), batchKey: 'sync', scenarioId: 'word-pair-B' });
        const initialMarker = 'Initial greeting carried by word-code pairing.';
        const followUpMarker = 'Follow-up world edit synced over syncSecret.';
        seedCharacterAndChat(A, { marker: initialMarker });
        seedWorld(A, WORLD_NAME, 'Before follow-up edit.');

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openLanSyncPanel(pageA);
            await startPairingSession(pageA, { categories: ['characters', 'chats', 'worlds'] });
            const wordCode = await readRenderedQrAndWords(pageA);

            await openAddBackend(pageB, 'pairExist');
            const winB = accountWindow(pageB);
            await winB.locator('[data-model="top.form.link"]').fill(wordCode);
            await expect(winB.locator('.dw-pair-hint.is-ok')).toBeVisible({ timeout: 10_000 });
            await winB.locator('[data-act="pair-accept"]').click();
            expect(await waitForSyncFlash(pageB)).toBe('success');

            await expect.poll(
                () => fs.existsSync(path.join(B.dataRoot, 'default-user', 'characters', CHAR_FILE)),
                { timeout: 15_000 },
            ).toBe(true);
            const charBytesA = fs.readFileSync(path.join(A.dataRoot, 'default-user', 'characters', CHAR_FILE));
            const charBytesB = fs.readFileSync(path.join(B.dataRoot, 'default-user', 'characters', CHAR_FILE));
            expect(charBytesB.equals(charBytesA)).toBe(true);

            await expect.poll(() => readUserFile(B, CHAT_REL), { timeout: 15_000 }).toContain(initialMarker);
            await expect.poll(() => readUserFile(B, `worlds/${WORLD_NAME}.json`), { timeout: 15_000 }).toContain('Before follow-up edit.');

            const id = backendIdOf(B);
            await expect.poll(() => {
                const regA = readRegistry(A);
                const regB = readRegistry(B);
                const entryA = regA.backends[id];
                const entryB = regB.backends[id];
                return Boolean(
                    entryA?.label
                    && entryB?.label
                    && entryA?.lan?.syncSecret
                    && entryB?.lan?.syncSecret
                    && entryA.label === entryA.lan.peerDeviceLabel
                    && entryB.label === entryB.lan.peerDeviceLabel,
                );
            }, { timeout: 15_000 }).toBe(true);

            const regA = readRegistry(A);
            const regB = readRegistry(B);
            // setLanAutoLabelIfBlank clears labelAuto once the peer device name is filled in.
            expect(regA.backends[id].labelAuto).toBeUndefined();
            expect(regB.backends[id].labelAuto).toBeUndefined();
            expect(regA.backends[id].lan.syncSecret).toMatch(/^[a-f0-9]{64}$/);
            expect(regB.backends[id].lan.syncSecret).toMatch(/^[a-f0-9]{64}$/);

            const labelOnA = regA.backends[id].label;
            const labelOnB = regB.backends[id].label;
            expect(labelOnA).not.toBe('Pending device');
            expect(labelOnB).not.toBe('Pending device');

            await openLanSyncPanel(pageA);
            await expect.poll(() => listPeers(pageA), { timeout: 10_000 }).toEqual([{ label: labelOnA }]);
            await openLanSyncPanel(pageB);
            await expect.poll(() => listPeers(pageB), { timeout: 10_000 }).toEqual([{ label: labelOnB }]);

            // Follow-up edit syncs over the persisted syncSecret.
            seedWorld(A, WORLD_NAME, followUpMarker);
            expect(await clickSyncNow(pageB, labelOnB)).toBe('success');
            await expect.poll(() => readUserFile(B, `worlds/${WORLD_NAME}.json`), { timeout: 15_000 }).toContain(followUpMarker);
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('importing a captured QR image automatically decodes, pairs, and syncs files', async ({ browser }, testInfo) => {
        test.setTimeout(180_000);
        requireTopAutoLanIp();

        const A = await startServer({ scope: currentScopeForResources(), batchKey: 'sync', scenarioId: 'qr-pair-A' });
        const B = await startServer({ scope: currentScopeForResources(), batchKey: 'sync', scenarioId: 'qr-pair-B' });
        const qrContent = 'Synced via captured QR code image import.';
        seedWorld(A, 'QrImportedWorld', qrContent);

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openLanSyncPanel(pageA);
            await startPairingSession(pageA, { categories: ['worlds'] });
            await readRenderedQrAndWords(pageA);

            const qrPngPath = testInfo.outputPath('pair-qr.png');
            await accountWindow(pageA).locator('.dw-qr-frame').screenshot({ path: qrPngPath });

            await openAddBackend(pageB, 'pairExist');
            const winB = accountWindow(pageB);
            await expect(winB.locator('[data-act="qr-import"]')).toBeVisible();
            await winB.locator('input[type="file"][accept="image/*"][data-role="qr-file"]').setInputFiles(qrPngPath);

            expect(await waitForSyncFlash(pageB)).toBe('success');
            await expect.poll(() => readUserFile(B, 'worlds/QrImportedWorld.json'), { timeout: 15_000 }).toContain(qrContent);
            const peersB = await listPeers(pageB);
            expect(peersB).toHaveLength(1);
            expect(peersB[0].label).not.toBe('');
            expect(peersB[0].label).not.toBe('Pending device');
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('listen: true pinned to 127.0.0.1 activates managed LAN listener on both peers and pairs via word code', async ({ browser }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({
            scope: currentScopeForResources(),
            batchKey: 'sync',
            scenarioId: 'loopback-listen-A',
            extraConfig: { listen: true, securityOverride: true, listenAddress: { ipv4: '127.0.0.1' } },
        });
        const B = await startServer({
            scope: currentScopeForResources(),
            batchKey: 'sync',
            scenarioId: 'loopback-listen-B',
            extraConfig: { listen: true, securityOverride: true, listenAddress: { ipv4: '127.0.0.1' } },
        });
        const marker = 'Synced from listen:true loopback-pinned server via managed LAN listener.';
        seedWorld(A, 'LoopbackRecoveredWorld', marker);

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openLanSyncPanel(pageA);
            await startPairingSession(pageA, { categories: ['worlds'] });
            const wordCode = await readRenderedQrAndWords(pageA);

            const bannerA = accountWindow(pageA).locator('.dw-banner[data-lan-listener="active"]');
            await expect(bannerA).toBeVisible();
            await expect(bannerA).toContainText(`${lanIp}:${A.port}`);

            await openAddBackend(pageB, 'pairExist');
            const winB = accountWindow(pageB);
            await winB.locator('[data-model="top.form.link"]').fill(wordCode);
            await expect(winB.locator('.dw-pair-hint.is-ok')).toBeVisible({ timeout: 10_000 });
            await winB.locator('[data-act="pair-accept"]').click();
            expect(await waitForSyncFlash(pageB)).toBe('success');

            await expect.poll(() => readUserFile(B, 'worlds/LoopbackRecoveredWorld.json'), { timeout: 15_000 }).toContain(marker);
            const id = backendIdOf(B);
            expect(readRegistry(A).backends[id]?.lan?.peerBaseUrl).toBe(`http://${lanIp}:${B.port}`);
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('listen: true with loopback-only IP whitelist allows direct LAN pairing while rejecting unauthenticated GET /', async ({ browser }) => {
        test.setTimeout(180_000);
        const lanIp = requireTopAutoLanIp();

        const A = await startServer({
            scope: currentScopeForResources(),
            batchKey: 'sync',
            scenarioId: 'whitelist-bypass-A',
            extraConfig: {
                listen: true,
                securityOverride: true,
                whitelistMode: true,
                whitelist: ['127.0.0.1'],
            },
        });
        const B = await startServer({ scope: currentScopeForResources(), batchKey: 'sync', scenarioId: 'whitelist-bypass-B' });
        const marker = 'Synced past loopback-only whitelist over direct LAN protocol route.';
        seedWorld(A, 'WhitelistBypassWorld', marker);

        // Unauthenticated browser GET / from the LAN IP remains blocked by the IP whitelist.
        const rootRes = await fetch(`http://${lanIp}:${A.port}/`);
        expect(rootRes.status).toBe(403);

        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        try {
            const pageA = await ctxA.newPage();
            const pageB = await ctxB.newPage();
            await awaitMainUI(pageA, A.baseURL);
            await awaitMainUI(pageB, B.baseURL);

            await openLanSyncPanel(pageA);
            await startPairingSession(pageA, { categories: ['worlds'] });
            const wordCode = await readRenderedQrAndWords(pageA);

            await openAddBackend(pageB, 'pairExist');
            const winB = accountWindow(pageB);
            await winB.locator('[data-model="top.form.link"]').fill(wordCode);
            await expect(winB.locator('.dw-pair-hint.is-ok')).toBeVisible({ timeout: 10_000 });
            await winB.locator('[data-act="pair-accept"]').click();
            expect(await waitForSyncFlash(pageB)).toBe('success');

            await expect.poll(() => readUserFile(B, 'worlds/WhitelistBypassWorld.json'), { timeout: 15_000 }).toContain(marker);
        } finally {
            await ctxA.close();
            await ctxB.close();
        }
    });

    test('surfaces honest permission_denied and pinned_unavailable diagnostics without ghost pending cards', async ({ browser }) => {
        test.setTimeout(180_000);

        const deniedServer = await startServer({
            scope: currentScopeForResources(),
            batchKey: 'sync',
            scenarioId: 'diag-denied',
            extraConfig: { enableUserAccounts: true, sync: { allowPrivateAddressesForUsers: false } },
        });
        const adminCtx = await browser.newContext();
        try {
            const adminPage = await adminCtx.newPage();
            await loginAs(adminPage, deniedServer.baseURL, { handle: 'default-user', password: '' });
            await createUserViaAdminUI(adminPage, { handle: 'alice', name: 'Alice', password: 'diag-password' });
        } finally {
            await adminCtx.close();
        }

        const aliceCtx = await browser.newContext();
        try {
            const page = await aliceCtx.newPage();
            await loginAs(page, deniedServer.baseURL, { handle: 'alice', password: 'diag-password' });
            await openLanSyncPanel(page);
            await startPairingSession(page, { categories: ['worlds'] });

            const win = accountWindow(page);
            const banner = win.locator('.dw-banner.error[data-pair-status="permission_denied"]');
            await expect(banner).toBeVisible({ timeout: 15_000 });
            await expect(banner).toContainText('Outbound LAN sync is disabled for this account');
            await expect(win.locator('[data-qr-slot]')).toHaveCount(0);
            await expect(win.locator('.dw-word-card')).toHaveCount(0);
            await expect(win.locator('.dw-linkbox')).toHaveCount(0);

            await win.locator('[data-act="done-pair"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'list');
            await expect(win.locator('.dw-card[data-backend]')).toHaveCount(0);
            expect(readRegistry(deniedServer, 'alice').backends).toEqual({});
        } finally {
            await aliceCtx.close();
        }

        const bogusIpv4 = '192.0.2.55';
        const pinnedServer = await startServer({
            scope: currentScopeForResources(),
            batchKey: 'sync',
            scenarioId: 'diag-pinned',
            extraConfig: {
                listen: true,
                securityOverride: true,
                protocol: { ipv4: true, ipv6: true },
                listenAddress: { ipv4: bogusIpv4, ipv6: '[::1]' },
            },
        });

        const pinnedCtx = await browser.newContext();
        try {
            const page = await pinnedCtx.newPage();
            await awaitMainUI(page, pinnedServer.baseURL);
            await openLanSyncPanel(page);
            await startPairingSession(page, { categories: ['worlds'] });

            const win = accountWindow(page);
            const banner = win.locator('.dw-banner.error[data-pair-status="pinned_unavailable"]');
            await expect(banner).toBeVisible({ timeout: 15_000 });
            await expect(banner).toContainText(`The configured LAN address (${bogusIpv4}) is unavailable on this device`);
            await expect(win.locator('[data-qr-slot]')).toHaveCount(0);
            await expect(win.locator('.dw-word-card')).toHaveCount(0);
            await expect(win.locator('.dw-linkbox')).toHaveCount(0);

            await win.locator('[data-act="done-pair"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'list');
            await expect(win.locator('.dw-card[data-backend]')).toHaveCount(0);
            expect(readRegistry(pinnedServer).backends).toEqual({});
        } finally {
            await pinnedCtx.close();
        }
    });
});
