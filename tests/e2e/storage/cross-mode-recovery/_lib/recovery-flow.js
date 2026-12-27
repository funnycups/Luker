// Shared Playwright flow for local cross-mode backup recovery e2e specs (fs <-> sqlite):
//   1. Start server in <sourceMode>.
//   2. Login -> pick character -> send a chat.
//   3. Open Account -> Backup -> Download backup ZIP to local disk.
//   4. Stop source server and start destination server in <destMode>.
//   5. Login -> confirm chat history is absent.
//   6. Open Account -> Restore -> select the ZIP -> Replace -> confirm.
//   7. Wait for the success reload and verify the restored chat in the destination engine.

import { expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { startServer } from '../../../../harness/server.js';
import { startMockLLM } from '../../../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../../../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName, sendMessageAndAwaitReply } from '../../../_lib/page.js';
import { accountWindow, answerWindowConfirm, closeAccountWindow, openAccountTab, pageHead } from '../../../_lib/account-window.js';

const SEED_MESSAGE = '*Whispers* The conversion ritual begins — 跨模式恢复 🌍';
const SEED_REPLY = '*Nods* Acknowledged, the lantern stays lit through the swap.';

/**
 * Run the local cross-mode recovery flow (fs / sqlite).
 *
 * @param {object} ctx
 * @param {object} ctx.scope
 * @param {import('@playwright/test').Page} ctx.page
 * @param {'fs'|'sqlite'} ctx.sourceMode
 * @param {'fs'|'sqlite'} ctx.destMode
 * @param {string} ctx.specId
 * @param {string} ctx.tempDir
 * @param {number} [ctx.seedLargeAssetBytes]
 */
export async function runCrossModeRecoveryFlow({ scope, page, sourceMode, destMode, specId, tempDir, seedLargeAssetBytes = 0 }) {
    fs.mkdirSync(tempDir, { recursive: true });

    let mock;
    try {
        mock = await startMockLLM({ scriptedReplies: [SEED_REPLY] });
        const sourceServer = await startServer({
            scope,
            batchKey: 'xmode',
            scenarioId: `${specId}-src-${sourceMode}`,
            extraConfig: { storage: { mode: sourceMode } },
        });
        {
            markOnboarded({ dataRoot: sourceServer.dataRoot });
            bootstrapCustomBackend({ dataRoot: sourceServer.dataRoot, baseURL: mock.baseURL, storageMode: sourceMode });
            appendConnectionProfile({ dataRoot: sourceServer.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, sourceServer.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await sendMessageAndAwaitReply(page, SEED_MESSAGE);
            await page.evaluate(() => {
                if (typeof window.saveChatConditional === 'function') return window.saveChatConditional();
                if (typeof window.saveChatDebounced === 'function') return window.saveChatDebounced.flush?.();
            }).catch(() => {});
            await page.waitForTimeout(2000);

            if (seedLargeAssetBytes > 0) {
                const filesDir = path.join(sourceServer.dataRoot, 'default-user', 'user', 'files');
                fs.mkdirSync(filesDir, { recursive: true });
                fs.writeFileSync(path.join(filesDir, 'multichunk-asset.bin'), crypto.randomBytes(seedLargeAssetBytes));
            }

            const backupZipPath = path.join(tempDir, 'backup.zip');
            await downloadBackupViaUI(page, backupZipPath);
            expect(fs.existsSync(backupZipPath)).toBe(true);
            expect(fs.statSync(backupZipPath).size).toBeGreaterThan(1024);

            await sourceServer.stop();

            const destServer = await startServer({
                scope,
                batchKey: 'xmode',
                scenarioId: `${specId}-dst-${destMode}`,
                extraConfig: { storage: { mode: destMode } },
            });
            {
                markOnboarded({ dataRoot: destServer.dataRoot });
                bootstrapCustomBackend({ dataRoot: destServer.dataRoot, baseURL: mock.baseURL, storageMode: destMode });
                appendConnectionProfile({ dataRoot: destServer.dataRoot, baseURL: mock.baseURL });

                await awaitMainUI(page, destServer.baseURL);
                await selectCharacterByName(page, 'Seraphina');
                const preChatSnapshot = await page.evaluate(() => {
                    const ctx = window.Luker?.getContext?.();
                    return (ctx?.chat || []).map(m => String(m.mes || ''));
                });
                expect(preChatSnapshot.some(m => m.includes('跨模式恢复'))).toBe(false);

                const restoreReload = page.waitForEvent('framenavigated', {
                    predicate: (frame) => frame === page.mainFrame(),
                    timeout: 120_000,
                });
                const chunkRequests = [];
                const recordChunkRequest = (req) => {
                    if (req.url().includes('/restore-backup/uploads/') && req.url().includes('/chunks/')) {
                        chunkRequests.push(req.url());
                    }
                };
                page.on('request', recordChunkRequest);
                try {
                    await restoreBackupViaUI(page, backupZipPath);
                    await restoreReload;
                } finally {
                    page.off('request', recordChunkRequest);
                }

                const verify = await readChatFromEngine(destServer.dataRoot, destMode);
                expect(verify.hasSeed).toBe(true);
                expect(verify.bodyLen).toBeGreaterThanOrEqual(2);

                if (seedLargeAssetBytes > 0) {
                    const restoredAsset = path.join(destServer.dataRoot, 'default-user', 'user', 'files', 'multichunk-asset.bin');
                    expect(fs.existsSync(restoredAsset)).toBe(true);
                    expect(fs.statSync(restoredAsset).size).toBe(seedLargeAssetBytes);
                    expect(chunkRequests.length).toBeGreaterThanOrEqual(2);
                }
            }
        }
    } finally {
        await mock?.stop();
    }
}

// --------------------------------------------------------------------------
// DOM-level helpers
// --------------------------------------------------------------------------

/**
 * Open the Account window on its Backup or Restore page
 * (User Settings -> Account -> Backup / Restore).
 * @param {import('@playwright/test').Page} page
 * @param {'backup'|'restore'} [tab]
 */
export async function openBackupManagerViaUI(page, tab = 'backup') {
    await openAccountTab(page, tab);
    await expect(pageHead(page)).toHaveAttribute('data-view', tab);
}

export async function downloadBackupViaUI(page, destPath, { timeout = 30_000 } = {}) {
    await openBackupManagerViaUI(page, 'backup');
    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout }),
        accountWindow(page).locator('[data-act="backup-go"]').click(),
    ]);
    await download.saveAs(destPath);
    await closeAccountWindow(page);
}

export async function restoreBackupViaUI(page, zipPath) {
    await openBackupManagerViaUI(page, 'restore');
    const win = accountWindow(page);

    const replace = win.locator('[data-act="mode"][data-set="restore"][data-mode="replace"]');
    await replace.click();
    await expect(replace).toHaveClass(/\bon\b/);

    await win.locator('input[data-role="file"]').setInputFiles(zipPath);
    await win.locator('.dw-file').waitFor({ state: 'visible', timeout: 10_000 });

    await win.locator('[data-act="restore-go"]').click();
    await answerWindowConfirm(page);

    // A clean restore reloads the page by itself; a restore that skipped
    // files waits on its "Reload page" button. Click it then, like a user.
    win.locator('[data-act="reload"]').click({ timeout: 120_000 }).catch(() => {});
}

/**
 * Read the migrated chat directly from the destination engine.
 *
 * @param {string} dataRoot
 * @param {'fs'|'sqlite'} destMode
 */
async function readChatFromEngine(dataRoot, destMode) {
    if (destMode === 'fs') {
        const chatsDir = path.join(dataRoot, 'default-user', 'chats');
        if (!fs.existsSync(chatsDir)) return { hasSeed: false, bodyLen: 0 };
        for (const cd of fs.readdirSync(chatsDir)) {
            const fullCharDir = path.join(chatsDir, cd);
            if (!fs.statSync(fullCharDir).isDirectory()) continue;
            for (const f of fs.readdirSync(fullCharDir)) {
                if (!f.endsWith('.jsonl')) continue;
                const content = fs.readFileSync(path.join(fullCharDir, f), 'utf8');
                if (content.includes('跨模式恢复')) {
                    const lines = content.split('\n').filter(Boolean);
                    return { hasSeed: true, bodyLen: lines.length - 1, charDir: cd, name: f };
                }
            }
        }
        return { hasSeed: false, bodyLen: 0 };
    }
    if (destMode === 'sqlite') {
        const sqlitePath = path.join(dataRoot, 'default-user', 'luker-storage.sqlite');
        if (!fs.existsSync(sqlitePath)) return { hasSeed: false, bodyLen: 0 };
        const Database = (await import('better-sqlite3')).default;
        const db = new Database(sqlitePath, { readonly: true });
        try {
            const msgStmt = db.prepare('SELECT doc FROM chat_messages WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = ? AND group_id = ? ORDER BY seq ASC');
            const rows = db.prepare('SELECT handle, char_dir, name, is_group, group_id FROM chats').all();
            for (const r of rows) {
                const body = msgStmt.all(r.handle, r.char_dir, r.name, r.is_group, r.group_id).map((m) => {
                    try { return JSON.parse(m.doc); } catch { return null; }
                }).filter(Boolean);
                const hasSeed = body.some(m => String(m?.mes || '').includes('跨模式恢复'));
                if (hasSeed) return { hasSeed: true, bodyLen: body.length, charDir: r.char_dir, name: r.name };
            }
            return { hasSeed: false, bodyLen: 0 };
        } finally {
            db.close();
        }
    }
    throw new Error(`readChatFromEngine: unsupported destMode "${destMode}"`);
}
