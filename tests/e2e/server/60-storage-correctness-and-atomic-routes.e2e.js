// #60 — Storage correctness, SQLite storage tooling, and atomic UI flows.
//
// End-to-end browser verification across three real UI flows:
//   1. Atomic default preset restore: pre-seeding a tweaked default preset
//      (with attached preset state, preset skill, and preset group membership)
//      before server boot and clicking `[data-preset-manager-restore]` issues a
//      single `POST /api/presets/restore-default` (200), zero delete-batch/
//      delete/save calls, restores the default value, and leaves state, skill,
//      and group membership intact on disk.
//   2. Atomic group chat import: creating a group via the real UI and importing
//      a JSONL group chat sends a single `POST /api/chats/group/import`,
//      returns `{ res, group }` (200), issues zero follow-up
//      `POST /api/groups/edit` calls, and renders the imported chat in past chats.
//   3. SQLite mode tooling: with `storage.mode = 'sqlite'`, Data Maid protects
//      DB-referenced user images, flags only the orphan image and orphan DB chat,
//      previews the orphan DB chat as JSONL text (200), and deletes it cleanly
//      (204); Storage Inspector reports non-zero chats/presets bytes and omits
//      `luker-storage.sqlite*` from other; Account → Reset → Reset Settings
//      resets SQLite settings cleanly (204).

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSidecarFilename } from '../../../src/storage/engines/sidecar-naming.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    editMessageViaUI,
    selectCharacterByName,
    selectUserSettingsCategory,
} from '../_lib/page.js';
import {
    accountWindow,
    closeAccountWindow,
    openAccountTab,
    openStorageInspectorPage,
    openUserSettingsDrawer,
    windowConfirm,
} from '../_lib/account-window.js';
import {
    closePastChatsPopup,
    importGroupChatViaUI,
    openPastChatsPopupForGroup,
    readGroupChatOnDisk,
    readGroupOnDisk,
    writeCharacterPng,
} from '../groups/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function seedDefaultSettingsBeforeStart(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    mkdirSync(userDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    markOnboarded({ dataRoot });
}

async function openLeftAiConfigDrawer(page) {
    const drawerIcon = page.locator('#leftNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    const closed = await drawerIcon.evaluate(el => el.classList.contains('closedIcon'));
    if (closed) {
        await drawerIcon.click();
        await expect(page.locator('#left-nav-panel')).toHaveClass(/\bopenDrawer\b/, { timeout: 5_000 });
    }
}

async function openRightNavDrawer(page) {
    const drawerIcon = page.locator('#rightNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    const closed = await drawerIcon.evaluate(el => el.classList.contains('closedIcon'));
    if (closed) {
        await drawerIcon.click();
        await page.waitForFunction(() => {
            const el = document.querySelector('#rightNavDrawerIcon');
            return el && el.classList.contains('openIcon');
        }, null, { timeout: 5_000 });
    }
}

async function confirmTopPopup(page) {
    const topPopup = page.locator('dialog.popup[open]').last();
    await expect(topPopup).toBeVisible({ timeout: 10_000 });
    const popupId = await topPopup.getAttribute('data-id');
    const popup = popupId ? page.locator(`dialog.popup[data-id="${popupId}"]`) : topPopup;
    await popup.locator('.popup-button-ok').click();
    await expect(popup).toBeHidden({ timeout: 10_000 });
}

function readSqliteSettings(dataRoot) {
    const dbPath = resolve(dataRoot, 'default-user', 'luker-storage.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
        const exists = db.prepare('SELECT 1 FROM settings WHERE handle = ?').get('default-user');
        if (!exists) return null;
        const rows = db.prepare('SELECT section, entry_key, doc FROM settings_entries WHERE handle = ?').all('default-user');
        const out = {};
        let hasExt = false;
        const ext = {};
        for (const r of rows) {
            const val = JSON.parse(r.doc);
            if (r.section === 'extension_settings') { hasExt = true; ext[r.entry_key] = val; }
            else { out[r.entry_key] = val; }
        }
        if (hasExt) out.extension_settings = ext;
        return out;
    } finally {
        db.close();
    }
}

function readSqliteChatRows(dataRoot) {
    const dbPath = resolve(dataRoot, 'default-user', 'luker-storage.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT handle, char_dir, name, is_group, group_id, header_doc FROM chats WHERE handle = ?').all('default-user');
    } finally {
        db.close();
    }
}

function countSqlitePresets(dataRoot) {
    const dbPath = resolve(dataRoot, 'default-user', 'luker-storage.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT COUNT(*) AS count FROM presets WHERE handle = ?').get('default-user').count;
    } finally {
        db.close();
    }
}

test.describe('#60 — storage correctness and atomic routes', () => {
    test('default preset restore uses single atomic endpoint and preserves state, skill, and group membership', async ({ page, resources }) => {
        const apiId = 'textgenerationwebui';
        const presetName = 'Default';
        const tweakedTemp = 1.73;
        const stateNamespace = 'e2e-restore-guard';
        const skillName = 'restore-guard-skill';
        const groupId = 'grp-restore-guard';

        const authenticDefaultPreset = JSON.parse(
            readFileSync(resolve(REPO_ROOT, 'default/content/presets/textgen/Default.json'), 'utf8'),
        );
        const expectedDefaultTemp = authenticDefaultPreset.temp;
        expect(expectedDefaultTemp).not.toBe(tweakedTemp);

        const dataDir = await resources.directory('atomic-preset-restore-seed');
        seedDefaultSettingsBeforeStart(dataDir.path);

        const userDir = resolve(dataDir.path, 'default-user');
        const textGenDir = resolve(userDir, 'TextGen Settings');
        mkdirSync(textGenDir, { recursive: true });

        const presetDiskPath = resolve(textGenDir, `${presetName}.json`);
        writeFileSync(presetDiskPath, JSON.stringify({ ...authenticDefaultPreset, temp: tweakedTemp }, null, 4));

        const stateDiskPath = resolve(textGenDir, buildSidecarFilename(presetName, stateNamespace));
        writeFileSync(stateDiskPath, JSON.stringify({ marker: 'keep-intact' }, null, 4));

        const skillDiskPath = resolve(userDir, 'skills', 'preset', presetName, skillName, 'SKILL.md');
        mkdirSync(resolve(skillDiskPath, '..'), { recursive: true });
        writeFileSync(
            skillDiskPath,
            `---\nname: ${skillName}\ndescription: Survives default preset restore\n---\nKeep intact.\n`,
            'utf8',
        );

        const settingsPath = resolve(userDir, 'settings.json');
        const seededSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        seededSettings.main_api = apiId;
        seededSettings.textgenerationwebui_settings = {
            ...(seededSettings.textgenerationwebui_settings || {}),
            preset: presetName,
            temp: tweakedTemp,
        };
        seededSettings.power_user = seededSettings.power_user || {};
        seededSettings.power_user.preset_groups = {
            ...(seededSettings.power_user.preset_groups || {}),
            [apiId]: [{ id: groupId, name: 'Pinned Defaults', presets: [presetName] }],
        };
        writeFileSync(settingsPath, JSON.stringify(seededSettings, null, 4));

        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'atomic-preset-restore',
            data: dataDir,
        });

        await awaitMainUI(page, server.baseURL);
        await openLeftAiConfigDrawer(page);
        await expect(page.locator('#main_api')).toHaveValue(apiId);
        await expect(page.locator('#settings_preset_textgenerationwebui')).toHaveValue(presetName);
        await expect(page.locator('#temp_counter_textgenerationwebui')).toHaveValue(String(tweakedTemp));

        const restoreDefaultResponses = [];
        let deleteBatchCalls = 0;
        let deleteCalls = 0;
        let saveCalls = 0;

        const onRequest = (req) => {
            if (req.method() !== 'POST') return;
            const pathname = new URL(req.url()).pathname;
            if (pathname === '/api/presets/delete-batch') {
                deleteBatchCalls++;
            } else if (pathname === '/api/presets/delete') {
                deleteCalls++;
            } else if (pathname === '/api/presets/save') {
                saveCalls++;
            }
        };
        const onResponse = (response) => {
            const req = response.request();
            if (req.method() !== 'POST') return;
            const pathname = new URL(response.url()).pathname;
            if (pathname === '/api/presets/restore-default') {
                restoreDefaultResponses.push(response.status());
            }
        };
        page.on('request', onRequest);
        page.on('response', onResponse);

        try {
            const restoreBtn = page.locator(`[data-preset-manager-restore="${apiId}"]`);
            await restoreBtn.waitFor({ state: 'visible', timeout: 10_000 });
            const restoreResponsePromise = page.waitForResponse(
                resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/presets/restore-default',
                { timeout: 15_000 },
            );
            await restoreBtn.click();
            await confirmTopPopup(page);
            const restoreResponse = await restoreResponsePromise;
            expect(restoreResponse.status()).toBe(200);

            await expect(page.locator('#temp_counter_textgenerationwebui')).toHaveValue(String(expectedDefaultTemp), { timeout: 10_000 });
            await page.waitForTimeout(300);
        } finally {
            page.off('request', onRequest);
            page.off('response', onResponse);
        }

        expect(restoreDefaultResponses).toEqual([200]);
        expect(deleteBatchCalls).toBe(0);
        expect(deleteCalls).toBe(0);
        expect(saveCalls).toBe(0);

        // Verify persisted preset document restored to default on disk while state, skill, and group survived.
        const presetAfterDisk = JSON.parse(readFileSync(presetDiskPath, 'utf8'));
        expect(presetAfterDisk.temp).toBe(expectedDefaultTemp);

        expect(existsSync(stateDiskPath)).toBe(true);
        expect(JSON.parse(readFileSync(stateDiskPath, 'utf8'))).toEqual({ marker: 'keep-intact' });

        expect(existsSync(skillDiskPath)).toBe(true);
        expect(readFileSync(skillDiskPath, 'utf8')).toContain(`name: ${skillName}`);

        const settingsAfterDisk = JSON.parse(readFileSync(settingsPath, 'utf8'));
        expect(settingsAfterDisk.power_user?.preset_groups?.[apiId]).toEqual([
            { id: groupId, name: 'Pinned Defaults', presets: [presetName] },
        ]);
    });

    test('group chat import commits atomically in one POST /api/chats/group/import with zero /api/groups/edit calls', async ({ page, resources }) => {
        const dataDir = await resources.directory('atomic-group-import-seed');
        seedDefaultSettingsBeforeStart(dataDir.path);

        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'atomic-group-import',
            data: dataDir,
        });
        await awaitMainUI(page, server.baseURL);

        // Create a group via the real right-nav UI.
        await openRightNavDrawer(page);
        await page.locator('#rm_button_group_chats').click();
        await page.locator('#rm_group_chats_block').waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('#rm_group_chat_name').fill('Harbor Watch Group');

        const firstCandidate = page.locator('#rm_group_add_members .group_member').first();
        await firstCandidate.waitFor({ state: 'visible', timeout: 10_000 });
        await firstCandidate.locator('[data-action="add"]').click();
        await page.locator('#rm_group_members .group_member').first().waitFor({ state: 'visible', timeout: 10_000 });

        const createGroupRespPromise = page.waitForResponse(
            resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/groups/create',
            { timeout: 15_000 },
        );
        await page.locator('#rm_group_submit').click();
        const createGroupResp = await createGroupRespPromise;
        expect(createGroupResp.status()).toBe(200);
        const createdGroup = await createGroupResp.json();
        const groupId = createdGroup.id;
        expect(groupId).toBeTruthy();

        const groupCard = page.locator(`#rm_print_characters_block .group_select[data-grid="${groupId}"]`);
        await groupCard.waitFor({ state: 'visible', timeout: 10_000 });
        await groupCard.click();

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Boolean(ctx.getCurrentChatId?.());
        }, null, { timeout: 15_000 });

        await openPastChatsPopupForGroup(page);

        const importEvents = [];
        const pendingReads = [];
        let groupEditCalls = 0;

        const onRequest = (req) => {
            if (req.method() !== 'POST') return;
            if (new URL(req.url()).pathname === '/api/groups/edit') {
                groupEditCalls++;
            }
        };
        const onResponse = (response) => {
            const req = response.request();
            if (req.method() !== 'POST') return;
            const pathname = new URL(response.url()).pathname;
            if (pathname === '/api/chats/group/import') {
                pendingReads.push((async () => {
                    const body = await response.json().catch(() => null);
                    importEvents.push({ status: response.status(), body });
                })());
            }
        };
        page.on('request', onRequest);
        page.on('response', onResponse);

        const jsonlPayload = [
            JSON.stringify({
                user_name: 'User',
                character_name: 'Seraphina',
                chat_metadata: { integrity: 'e2e-atomic-group-import' },
            }),
            JSON.stringify({
                name: 'Seraphina',
                is_user: false,
                is_system: false,
                send_date: '2026-12-19',
                mes: '*Logs the rising harbor tide on the slate.*',
            }),
            JSON.stringify({
                name: 'User',
                is_user: true,
                is_system: false,
                send_date: '2026-12-19',
                mes: 'Confirm the outer beacon stayed lit overnight.',
            }),
        ].join('\n');

        let importedChatId;
        try {
            importedChatId = await importGroupChatViaUI(page, jsonlPayload, 'harbor-atomic-import.jsonl');
            await page.waitForTimeout(300);
            await Promise.all(pendingReads);
        } finally {
            page.off('request', onRequest);
            page.off('response', onResponse);
        }

        expect(importedChatId).toBeTruthy();
        expect(importEvents).toHaveLength(1);
        expect(importEvents[0].status).toBe(200);
        expect(importEvents[0].body).toMatchObject({
            res: importedChatId,
            group: expect.objectContaining({ id: groupId }),
        });
        expect(importEvents[0].body.group.chats).toContain(importedChatId);
        expect(groupEditCalls).toBe(0);

        await expect(page.locator(`#select_chat_div .select_chat_block[file_name="${importedChatId}"]`)).toBeVisible();
        await closePastChatsPopup(page);

        const groupOnDisk = readGroupOnDisk(server.dataRoot, groupId);
        expect(groupOnDisk.chats).toContain(importedChatId);
        const importedDisk = readGroupChatOnDisk(server.dataRoot, importedChatId);
        expect(importedDisk.messages.map(m => m.mes)).toEqual([
            '*Logs the rising harbor tide on the slate.*',
            'Confirm the outer beacon stayed lit overnight.',
        ]);
    });

    test('SQLite mode supports Data Maid DB orphan preview and delete, accurate Storage Inspector usage, and UI settings reset', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const dataDir = await resources.directory('sqlite-tooling-e2e-seed');
        seedDefaultSettingsBeforeStart(dataDir.path);

        const userRoot = resolve(dataDir.path, 'default-user');
        const charsDir = resolve(userRoot, 'characters');
        const imagesDir = resolve(userRoot, 'user', 'images', 'default_Seraphina');
        mkdirSync(imagesDir, { recursive: true });

        const seedPngBytes = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
        const referencedImageName = 'referenced-beacon.png';
        const orphanImageName = 'unreferenced-driftwood.png';
        const referencedImagePath = resolve(imagesDir, referencedImageName);
        const orphanImagePath = resolve(imagesDir, orphanImageName);
        writeFileSync(referencedImagePath, seedPngBytes);
        writeFileSync(orphanImagePath, seedPngBytes);

        const orphanCharAvatar = 'orphan-temp-char.png';
        const orphanCharDir = 'orphan-temp-char';
        const orphanMessage = 'Orphan lighthouse journal entry';
        writeCharacterPng({
            dataRoot: dataDir.path,
            avatarFile: orphanCharAvatar,
            card: {
                name: 'Orphan Harbor Keeper',
                description: 'Temporary keeper whose card will be removed to create an orphan DB chat.',
                first_mes: '*Sets down the brass logbook.*',
            },
        });

        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'sqlite-tooling-e2e',
            extraConfig: { storage: { mode: 'sqlite' } },
            data: dataDir,
        });

        await awaitMainUI(page, server.baseURL);
        await expect(page.locator('dialog.popup.lw-onb-dialog')).toHaveCount(0);

        // Save a live chat for Seraphina referencing referencedImageName through the real message editor UI.
        await selectCharacterByName(page, 'Seraphina');
        await editMessageViaUI(page, 0, `Look at the harbor beacon: /user/images/default_Seraphina/${referencedImageName}`);
        const seraphinaChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
        expect(seraphinaChatId).toBeTruthy();

        // Open Orphan Harbor Keeper, edit its chat message via the real UI, switch away, and unlink its PNG on disk.
        await selectCharacterByName(page, 'Orphan Harbor Keeper');
        await editMessageViaUI(page, 0, orphanMessage);
        const orphanChatName = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
        expect(orphanChatName).toBeTruthy();

        await selectCharacterByName(page, 'Seraphina');
        unlinkSync(resolve(charsDir, orphanCharAvatar));

        const chatRowsBefore = readSqliteChatRows(server.dataRoot);
        expect(chatRowsBefore.some(r => r.char_dir === 'default_Seraphina' && r.name === seraphinaChatId)).toBe(true);
        expect(chatRowsBefore.some(r => r.char_dir === orphanCharDir && r.name === orphanChatName)).toBe(true);
        expect(countSqlitePresets(server.dataRoot)).toBeGreaterThan(0);

        // ----------------------------------------------------------------
        // (1) Data Maid UI: image protection, orphan DB chat preview & delete
        // ----------------------------------------------------------------
        await openUserSettingsDrawer(page);
        await selectUserSettingsCategory(page, 'notifications');
        const cleanUpBtn = page.locator('#data_maid_button');
        await cleanUpBtn.waitFor({ state: 'visible', timeout: 10_000 });
        await cleanUpBtn.click();

        const maidDialog = page.locator('.dataMaidDialogContainer');
        await maidDialog.waitFor({ state: 'visible', timeout: 10_000 });

        const reportRespPromise = page.waitForResponse(
            resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/data-maid/report',
            { timeout: 60_000 },
        );
        await maidDialog.locator('.dataMaidStartButton').click();
        const reportResp = await reportRespPromise;
        expect(reportResp.status()).toBe(200);
        const { report } = await reportResp.json();

        const imageNames = report.images.map(item => item.name);
        expect(
            imageNames,
            `Data Maid must flag only ${orphanImageName} and protect ${referencedImageName}`,
        ).toEqual([orphanImageName]);

        const reportedChats = report.chats.map(item => `${item.parent}/${item.name}`);
        expect(
            reportedChats,
            `Data Maid must flag only ${orphanCharDir}/${orphanChatName}.jsonl and protect default_Seraphina/${seraphinaChatId}.jsonl`,
        ).toEqual([`${orphanCharDir}/${orphanChatName}.jsonl`]);
        const orphanChatEntry = report.chats.find(item => item.parent === orphanCharDir && item.name === `${orphanChatName}.jsonl`);
        expect(orphanChatEntry).toBeTruthy();

        const imagesCategory = maidDialog.locator('.dataMaidCategory').filter({
            has: page.locator('.dataMaidCategoryName', { hasText: /^\s*Images\s*$/ }),
        }).first();
        await imagesCategory.waitFor({ state: 'visible', timeout: 10_000 });
        await imagesCategory.locator('.inline-drawer-toggle').click();
        await expect(imagesCategory).toContainText(orphanImageName);
        await expect(imagesCategory).not.toContainText(referencedImageName);

        const chatsCategory = maidDialog.locator('.dataMaidCategory').filter({
            has: page.locator('.dataMaidCategoryName', { hasText: /^\s*Chats\s*$/ }),
        }).first();
        await chatsCategory.waitFor({ state: 'visible', timeout: 10_000 });
        await chatsCategory.locator('.inline-drawer-toggle').click();

        const orphanRow = chatsCategory.locator(`.dataMaidItem[data-hash="${orphanChatEntry.hash}"]`);
        await orphanRow.waitFor({ state: 'visible', timeout: 10_000 });

        const viewRespPromise = page.waitForResponse(
            resp => resp.request().method() === 'GET' && new URL(resp.url()).pathname === '/api/data-maid/view',
            { timeout: 15_000 },
        );
        await orphanRow.locator('.dataMaidItemView').click();
        const viewResp = await viewRespPromise;
        expect(viewResp.status()).toBe(200);
        expect(viewResp.headers()['content-type'] || '').toContain('text/plain');
        const previewText = await viewResp.text();
        const previewLines = previewText.trim().split('\n').map(line => JSON.parse(line));
        expect(previewLines.length).toBeGreaterThanOrEqual(2);
        expect(previewLines.slice(1).some(m => m.mes === orphanMessage)).toBe(true);

        const textView = page.locator('dialog.popup[open] textarea.dataMaidTextView').last();
        await expect(textView).toBeVisible({ timeout: 10_000 });
        await expect(textView).toHaveValue(new RegExp(orphanMessage));
        await page.keyboard.press('Escape');
        await expect(textView).toBeHidden({ timeout: 10_000 });

        const deleteRespPromise = page.waitForResponse(
            resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/data-maid/delete',
            { timeout: 15_000 },
        );
        await orphanRow.locator('.dataMaidItemDelete').click();
        await confirmTopPopup(page);
        const deleteResp = await deleteRespPromise;
        expect(deleteResp.status()).toBe(204);
        await expect(orphanRow).toHaveCount(0);

        await page.keyboard.press('Escape');
        await expect(maidDialog).toBeHidden({ timeout: 10_000 });

        const chatRowsAfterDelete = readSqliteChatRows(server.dataRoot);
        expect(chatRowsAfterDelete.some(r => r.char_dir === orphanCharDir && r.name === orphanChatName)).toBe(false);
        expect(chatRowsAfterDelete.some(r => r.char_dir === 'default_Seraphina' && r.name === seraphinaChatId)).toBe(true);
        expect(existsSync(referencedImagePath)).toBe(true);

        // ----------------------------------------------------------------
        // (2) Storage Inspector UI: non-zero chats/presets, no sqlite double-count
        // ----------------------------------------------------------------
        const l1RespPromise = page.waitForResponse(async (resp) => {
            if (resp.request().method() !== 'POST') return false;
            if (new URL(resp.url()).pathname !== '/api/users/storage/inspect') return false;
            const reqBody = resp.request().postDataJSON();
            return Array.isArray(reqBody?.path) ? reqBody.path.length === 0 : true;
        }, { timeout: 15_000 });

        const inspector = await openStorageInspectorPage(page, 'server');
        const l1Resp = await l1RespPromise;
        expect(l1Resp.status()).toBe(200);
        const l1Body = await l1Resp.json();
        const chatsEntry = l1Body.entries.find(e => e.key === 'chats');
        const presetsEntry = l1Body.entries.find(e => e.key === 'presets');
        expect(chatsEntry?.sizeBytes, `chats should report non-zero SQLite bytes: ${JSON.stringify(l1Body.entries)}`).toBeGreaterThan(0);
        expect(presetsEntry?.sizeBytes, `presets should report non-zero SQLite bytes: ${JSON.stringify(l1Body.entries)}`).toBeGreaterThan(0);

        await expect(inspector.locator('.storageInspectorEntry[data-key="chats"]')).toBeVisible();
        await expect(inspector.locator('.storageInspectorEntry[data-key="presets"]')).toBeVisible();

        const otherRespPromise = page.waitForResponse(async (resp) => {
            if (resp.request().method() !== 'POST') return false;
            if (new URL(resp.url()).pathname !== '/api/users/storage/inspect') return false;
            const reqBody = resp.request().postDataJSON();
            return Array.isArray(reqBody?.path) && reqBody.path.length === 1 && reqBody.path[0] === 'other';
        }, { timeout: 15_000 });
        await inspector.locator('.storageInspectorEntry[data-key="other"]').click();
        const otherResp = await otherRespPromise;
        expect(otherResp.status()).toBe(200);
        const otherBody = await otherResp.json();
        const sqliteEntries = otherBody.entries.filter(
            e => String(e.key || '').startsWith('luker-storage.sqlite') || String(e.label || '').startsWith('luker-storage.sqlite'),
        );
        expect(sqliteEntries, `luker-storage.sqlite* must be excluded from other: ${JSON.stringify(otherBody.entries)}`).toEqual([]);
        await expect(accountWindow(page)).not.toContainText('luker-storage.sqlite');
        await closeAccountWindow(page);

        // ----------------------------------------------------------------
        // (3) Settings reset via visible Account → Reset → Reset Settings UI
        // ----------------------------------------------------------------
        const advDrawer = page.locator('#advanced-formatting-button');
        if (await advDrawer.locator('.drawer-icon.closedIcon').count() > 0) {
            await advDrawer.locator('.drawer-toggle').click();
        }
        const trimSpacesToggle = page.locator('#trim_spaces');
        await trimSpacesToggle.scrollIntoViewIfNeeded();
        const defaultTrimSpaces = await trimSpacesToggle.isChecked();

        const saveSettingPromise = page.waitForResponse(
            resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname.startsWith('/api/settings/'),
            { timeout: 15_000 },
        );
        await trimSpacesToggle.setChecked(!defaultTrimSpaces);
        expect((await saveSettingPromise).ok()).toBe(true);
        expect(readSqliteSettings(server.dataRoot)?.power_user?.trim_spaces).toBe(!defaultTrimSpaces);

        await openAccountTab(page, 'reset');
        await accountWindow(page).locator('[data-act="push"][data-view="resetSettings"]').click();
        const resetRespPromise = page.waitForResponse(
            resp => resp.request().method() === 'POST' && new URL(resp.url()).pathname === '/api/users/reset-settings',
            { timeout: 15_000 },
        );
        await accountWindow(page).locator('[data-act="reset-settings-go"]').click();
        const confirmModal = windowConfirm(page);
        await expect(confirmModal).toBeVisible({ timeout: 10_000 });
        await confirmModal.locator('[data-r="1"]').click();
        const resetResp = await resetRespPromise;
        expect(resetResp.status()).toBe(204);

        const settingsAfterReset = readSqliteSettings(server.dataRoot);
        expect(settingsAfterReset).toBeTruthy();
        expect(settingsAfterReset.power_user?.trim_spaces).toBe(defaultTrimSpaces);
    });
});
