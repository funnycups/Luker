// #59 — Storage correctness, SQLite storage tooling, and atomic routes.
//
// End-to-end browser verification across three flows:
//   1. Atomic default preset restore: tweaking a default preset (with attached
//      preset state, preset skill, and preset group membership) and clicking
//      [data-preset-manager-restore] issues a single POST /api/presets/restore-default
//      (200), zero delete-batch/delete/save calls, restores the default value,
//      and leaves state, skill, and group membership intact.
//      Note: public/index.html renders [data-preset-manager-restore] for
//      textgenerationwebui (not openai), so the real UI click exercises the
//      textgenerationwebui Default preset through the shared handler.
//   2. Atomic group chat import: creating a group via the real UI and importing
//      a JSONL group chat sends a single POST /api/chats/group/import carrying
//      group_id, returns { res, group } (200), issues zero follow-up
//      POST /api/groups/edit calls, and renders the imported chat in past chats.
//   3. SQLite mode tooling: with storage.mode = 'sqlite', Data Maid protects
//      DB-referenced user images, flags only the orphan image and orphan DB chat,
//      previews the orphan DB chat as JSONL text (200), and deletes it cleanly
//      (204); Storage Inspector reports non-zero chats/presets bytes and omits
//      luker-storage.sqlite* from other; POST /api/users/reset-settings resets
//      SQLite settings cleanly (204).

import { test, expect } from '../../harness/playwright.js';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait, selectUserSettingsCategory } from '../_lib/page.js';
import { accountWindow, closeAccountWindow, openStorageInspectorPage } from '../_lib/account-window.js';
import {
    closePastChatsPopup,
    importGroupChatViaUI,
    openPastChatsPopupForGroup,
    readGroupChatOnDisk,
    readGroupOnDisk,
    writeCharacterPng,
} from '../groups/_helpers.js';

async function apiFetch(page, url, { method = 'GET', body, headers = {} } = {}) {
    return page.evaluate(async ({ targetUrl, reqMethod, reqBody, extraHeaders }) => {
        const csrfResp = await fetch('/csrf-token', { credentials: 'same-origin' });
        const { token } = await csrfResp.json();
        const reqHeaders = { 'X-CSRF-Token': token, ...extraHeaders };
        const init = { method: reqMethod, credentials: 'same-origin', headers: reqHeaders };
        if (reqBody !== undefined) {
            reqHeaders['Content-Type'] = 'application/json';
            init.body = JSON.stringify(reqBody);
        }
        const resp = await fetch(targetUrl, init);
        const text = await resp.text();
        return {
            status: resp.status,
            contentType: resp.headers.get('content-type') || '',
            text,
        };
    }, { targetUrl: url, reqMethod: method, reqBody: body, extraHeaders: headers });
}

async function openLeftAiConfigDrawer(page) {
    const drawerIcon = page.locator('#leftNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    const closed = await drawerIcon.evaluate(el => el.classList.contains('closedIcon'));
    if (closed) {
        await page.locator('#ai-config-button .drawer-toggle').click();
        await page.waitForFunction(() => {
            const el = document.querySelector('#leftNavDrawerIcon');
            return el && el.classList.contains('openIcon');
        }, null, { timeout: 5_000 });
    }
}

async function openRightNavDrawer(page) {
    const drawerIcon = page.locator('#rightNavDrawerIcon');
    await drawerIcon.waitFor({ state: 'visible', timeout: 10_000 });
    const closed = await drawerIcon.evaluate(el => el.classList.contains('closedIcon'));
    if (closed) {
        await page.locator('#rightNavDrawerIcon').evaluate(el => (el.closest('.drawer-toggle') || el).click());
        await page.waitForFunction(() => {
            const el = document.querySelector('#rightNavDrawerIcon');
            return el && el.classList.contains('openIcon');
        }, null, { timeout: 5_000 });
    }
}

async function openUserSettingsDrawer(page) {
    const settingsDrawer = page.locator('#user-settings-button');
    await settingsDrawer.waitFor({ state: 'visible', timeout: 10_000 });
    const drawerClosed = await page.locator('#user-settings-button .drawer-icon.closedIcon').count().then(n => n > 0);
    if (drawerClosed) {
        await page.locator('#user-settings-button .drawer-toggle').click();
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
        const row = db.prepare('SELECT doc FROM settings WHERE handle = ?').get('default-user');
        return row ? JSON.parse(row.doc) : null;
    } finally {
        db.close();
    }
}

function readSqliteChatRows(dataRoot) {
    const dbPath = resolve(dataRoot, 'default-user', 'luker-storage.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT handle, char_dir, name, is_group, group_id, doc FROM chats WHERE handle = ?').all('default-user');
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

test.describe('#59 — storage correctness and atomic routes', () => {
    test('default preset restore uses single atomic endpoint and preserves state, skill, and group membership', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'atomic-preset-restore',
        });
        markOnboarded({ dataRoot: server.dataRoot });
        await awaitMainUI(page, server.baseURL);

        const apiId = 'textgenerationwebui';
        const presetName = 'Default';
        const tweakedTemp = 1.73;
        const stateNamespace = 'e2e-restore-guard';
        const skillName = 'restore-guard-skill';
        const groupId = 'grp-restore-guard';

        // Read the authentic default preset so setup only tweaks temp.
        const defaultLookup = await apiFetch(page, '/api/presets/restore', {
            method: 'POST',
            body: { apiId, name: presetName },
        });
        expect(defaultLookup.status, `default lookup failed: ${defaultLookup.text}`).toBe(200);
        const defaultPayload = JSON.parse(defaultLookup.text);
        expect(defaultPayload.isDefault).toBe(true);
        const expectedDefaultTemp = defaultPayload.preset.temp;
        expect(expectedDefaultTemp).not.toBe(tweakedTemp);

        // Save tweaked Default preset.
        const tweakedPreset = { ...defaultPayload.preset, temp: tweakedTemp };
        const saveRes = await apiFetch(page, '/api/presets/save', {
            method: 'POST',
            body: { apiId, name: presetName, preset: tweakedPreset },
        });
        expect(saveRes.status, `preset save failed: ${saveRes.text}`).toBe(200);

        // Attach preset state sidecar.
        const statePatchRes = await apiFetch(page, '/api/presets/state/patch', {
            method: 'POST',
            body: {
                apiId,
                name: presetName,
                namespace: stateNamespace,
                operations: [{ op: 'add', path: '/marker', value: 'keep-intact' }],
            },
        });
        expect(statePatchRes.status, `state patch failed: ${statePatchRes.text}`).toBe(200);

        // Install a preset-scoped skill.
        const skillInstallRes = await apiFetch(page, `/api/skills/${encodeURIComponent(`preset/${presetName}`)}`, {
            method: 'POST',
            body: {
                payload: {
                    files: [
                        {
                            path: 'SKILL.md',
                            encoding: 'utf8',
                            content: `---\nname: ${skillName}\ndescription: Survives default preset restore\n---\nKeep intact.\n`,
                        },
                    ],
                },
            },
        });
        expect(skillInstallRes.status, `skill install failed: ${skillInstallRes.text}`).toBe(200);

        // Persist preset group membership and select textgenerationwebui / Default.
        const settingsGetRes = await apiFetch(page, '/api/settings/get', { method: 'POST', body: {} });
        expect(settingsGetRes.status).toBe(200);
        const currentSettings = JSON.parse(JSON.parse(settingsGetRes.text).settings);
        const existingGroups = currentSettings.power_user?.preset_groups;
        const nextPresetGroups = {
            ...(existingGroups && typeof existingGroups === 'object' ? existingGroups : {}),
            [apiId]: [{ id: groupId, name: 'Pinned Defaults', presets: [presetName] }],
        };
        const patchOps = [
            { op: existingGroups ? 'replace' : 'add', path: '/power_user/preset_groups', value: nextPresetGroups },
            { op: 'replace', path: '/main_api', value: apiId },
            { op: 'replace', path: '/textgenerationwebui_settings/preset', value: presetName },
            { op: 'replace', path: '/textgenerationwebui_settings/temp', value: tweakedTemp },
        ];
        const settingsPatchRes = await apiFetch(page, '/api/settings/patch', {
            method: 'POST',
            body: { operations: patchOps },
        });
        expect(settingsPatchRes.status, `settings patch failed: ${settingsPatchRes.text}`).toBe(200);

        await reloadAndAwait(page, server.baseURL);
        await openLeftAiConfigDrawer(page);
        await expect(page.locator('#main_api')).toHaveValue(apiId);
        await expect(page.locator('#settings_preset_textgenerationwebui')).toHaveValue(presetName);
        await expect(page.locator('#temp_counter_textgenerationwebui')).toHaveValue(String(tweakedTemp));

        // Record network traffic across the real restore UI action.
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
            // Allow any accidental trailing mutations to surface before asserting counts.
            await page.waitForTimeout(300);
        } finally {
            page.off('request', onRequest);
            page.off('response', onResponse);
        }

        expect(restoreDefaultResponses).toEqual([200]);
        expect(deleteBatchCalls).toBe(0);
        expect(deleteCalls).toBe(0);
        expect(saveCalls).toBe(0);

        // Verify persisted preset document restored to default.
        const presetAfterRes = await apiFetch(page, `/api/presets/get?account=default-user&apiId=${encodeURIComponent(apiId)}&name=${encodeURIComponent(presetName)}`);
        expect(presetAfterRes.status, `preset get failed: ${presetAfterRes.text}`).toBe(200);
        expect(JSON.parse(presetAfterRes.text).temp).toBe(expectedDefaultTemp);

        // Verify preset state sidecar survived.
        const stateAfterRes = await apiFetch(
            page,
            `/api/presets/state/get?account=default-user&apiId=${encodeURIComponent(apiId)}&name=${encodeURIComponent(presetName)}&namespace=${encodeURIComponent(stateNamespace)}`,
        );
        expect(stateAfterRes.status, `preset state get failed: ${stateAfterRes.text}`).toBe(200);
        expect(JSON.parse(stateAfterRes.text)).toMatchObject({ ok: true, data: { marker: 'keep-intact' } });

        // Verify preset skill survived.
        const skillsAfterRes = await apiFetch(page, `/api/skills?scope=${encodeURIComponent(`preset/${presetName}`)}`);
        expect(skillsAfterRes.status).toBe(200);
        const skillsBody = JSON.parse(skillsAfterRes.text);
        const skillNames = (Array.isArray(skillsBody) ? skillsBody : (skillsBody.skills || [])).map(s => s.name);
        expect(skillNames).toContain(skillName);

        // Verify preset group membership survived.
        const settingsAfterRes = await apiFetch(page, '/api/settings/get', { method: 'POST', body: {} });
        expect(settingsAfterRes.status).toBe(200);
        const settingsAfter = JSON.parse(JSON.parse(settingsAfterRes.text).settings);
        expect(settingsAfter.power_user?.preset_groups?.[apiId]).toEqual([
            { id: groupId, name: 'Pinned Defaults', presets: [presetName] },
        ]);
    });

    test('group chat import commits atomically in one POST /api/chats/group/import with zero /api/groups/edit calls', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'atomic-group-import',
        });
        markOnboarded({ dataRoot: server.dataRoot });
        await awaitMainUI(page, server.baseURL);

        // Create a group via the real right-nav UI.
        await openRightNavDrawer(page);
        await page.locator('#rm_button_group_chats').click();
        await page.locator('#rm_group_chats_block').waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('#rm_group_chat_name').fill('Harbor Watch Group');

        const firstCandidate = page.locator('#rm_group_add_members .group_member').first();
        await firstCandidate.waitFor({ state: 'visible', timeout: 10_000 });
        await firstCandidate.locator('[data-action="add"]').evaluate(el => el.click());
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

        // Click the newly created group card in the list to open its chat via real UI.
        const groupCard = page.locator(`#rm_print_characters_block .group_select[data-grid="${groupId}"]`);
        await groupCard.waitFor({ state: 'visible', timeout: 10_000 });
        await groupCard.click();

        // Wait until the newly created group chat is active in the UI.
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Boolean(ctx.getCurrentChatId?.());
        }, null, { timeout: 15_000 });

        await openPastChatsPopupForGroup(page);

        const importEvents = [];
        const pendingReads = [];
        let groupEditCalls = 0;

        // Read-only tap on window.fetch to inspect outgoing FormData fields when Chromium omits multipart File bodies from CDP postData.
        await page.evaluate(() => {
            window.__groupImportFormFields = [];
            const originalFetch = window.fetch.bind(window);
            window.__origFetchForImportSpy = originalFetch;
            window.fetch = function (input, init) {
                const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input?.url || '');
                if (url.includes('/api/chats/group/import') && init?.body instanceof FormData) {
                    window.__groupImportFormFields.push({
                        group_id: init.body.get('group_id'),
                        groupId: init.body.get('groupId'),
                    });
                }
                return originalFetch(input, init);
            };
        });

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
                    const postData = req.postDataBuffer()?.toString('latin1') || req.postData() || '';
                    const body = await response.json().catch(() => null);
                    importEvents.push({ status: response.status(), postData, body });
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
        let capturedFields = [];
        try {
            importedChatId = await importGroupChatViaUI(page, jsonlPayload, 'harbor-atomic-import.jsonl');
            await page.waitForTimeout(300);
            await Promise.all(pendingReads);
            capturedFields = await page.evaluate(() => window.__groupImportFormFields || []);
        } finally {
            page.off('request', onRequest);
            page.off('response', onResponse);
            if (!page.isClosed()) {
                await page.evaluate(() => {
                    if (window.__origFetchForImportSpy) {
                        window.fetch = window.__origFetchForImportSpy;
                        delete window.__origFetchForImportSpy;
                    }
                    delete window.__groupImportFormFields;
                });
            }
        }

        expect(importedChatId).toBeTruthy();
        expect(importEvents).toHaveLength(1);
        expect(importEvents[0].status).toBe(200);
        if (importEvents[0].postData) {
            expect(importEvents[0].postData).toContain('name="group_id"');
            expect(importEvents[0].postData).toContain(groupId);
        } else {
            expect(capturedFields).toHaveLength(1);
            expect(capturedFields[0].group_id).toBe(groupId);
        }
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

    test('SQLite mode supports Data Maid DB orphan preview and delete, accurate Storage Inspector usage, and settings reset', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'sqlite-tooling-e2e',
            extraConfig: { storage: { mode: 'sqlite' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        const userRoot = resolve(server.dataRoot, 'default-user');
        const charsDir = resolve(userRoot, 'characters');
        const imagesDir = resolve(userRoot, 'user', 'images', 'default_Seraphina');
        mkdirSync(imagesDir, { recursive: true });

        const seedPngBytes = readFileSync(resolve(charsDir, 'default_Seraphina.png'));
        const referencedImageName = 'referenced-beacon.png';
        const orphanImageName = 'unreferenced-driftwood.png';
        const referencedImagePath = resolve(imagesDir, referencedImageName);
        const orphanImagePath = resolve(imagesDir, orphanImageName);
        writeFileSync(referencedImagePath, seedPngBytes);
        writeFileSync(orphanImagePath, seedPngBytes);

        // Create a temporary character PNG so its chat can be saved legitimately and then orphaned.
        const orphanCharAvatar = 'orphan-temp-char.png';
        const orphanCharDir = 'orphan-temp-char';
        const orphanChatName = 'orphan-lighthouse-log';
        const orphanMessage = 'Orphan lighthouse journal entry';
        writeCharacterPng({
            dataRoot: server.dataRoot,
            avatarFile: orphanCharAvatar,
            card: {
                name: 'Orphan Harbor Keeper',
                description: 'Temporary keeper whose card will be removed to create an orphan DB chat.',
                first_mes: '*Sets down the brass logbook.*',
            },
        });

        await awaitMainUI(page, server.baseURL);
        await expect(page.locator('dialog.popup.lw-onb-dialog')).toHaveCount(0);

        // Save a live chat for default_Seraphina referencing one user image.
        const liveChatSave = await apiFetch(page, '/api/chats/save', {
            method: 'POST',
            body: {
                avatar_url: 'default_Seraphina.png',
                ch_name: 'Seraphina',
                file_name: 'live-beacon-chat',
                chat: [
                    { user_name: 'User', character_name: 'Seraphina', create_date: '2026-12-19@01h00m00s', chat_metadata: {} },
                    {
                        name: 'Seraphina',
                        is_user: false,
                        is_system: false,
                        send_date: '2026-12-19',
                        mes: `Look at the harbor beacon: /user/images/default_Seraphina/${referencedImageName}`,
                    },
                ],
                force: true,
            },
        });
        expect(liveChatSave.status, `live chat save failed: ${liveChatSave.text}`).toBe(200);

        // Save a chat for the temporary character, then remove its character PNG from disk.
        const orphanChatSave = await apiFetch(page, '/api/chats/save', {
            method: 'POST',
            body: {
                avatar_url: orphanCharAvatar,
                ch_name: 'Orphan Harbor Keeper',
                file_name: orphanChatName,
                chat: [
                    { user_name: 'User', character_name: 'Orphan Harbor Keeper', create_date: '2026-12-19@02h00m00s', chat_metadata: {} },
                    {
                        name: 'Orphan Harbor Keeper',
                        is_user: false,
                        is_system: false,
                        send_date: '2026-12-19',
                        mes: orphanMessage,
                    },
                ],
                force: true,
            },
        });
        expect(orphanChatSave.status, `orphan chat save failed: ${orphanChatSave.text}`).toBe(200);
        unlinkSync(resolve(charsDir, orphanCharAvatar));

        // Ensure SQLite actually holds both chats and automatically seeded presets.
        const chatRowsBefore = readSqliteChatRows(server.dataRoot);
        expect(chatRowsBefore.some(r => r.char_dir === 'default_Seraphina' && r.name === 'live-beacon-chat')).toBe(true);
        expect(chatRowsBefore.some(r => r.char_dir === orphanCharDir && r.name === orphanChatName)).toBe(true);
        expect(countSqlitePresets(server.dataRoot)).toBeGreaterThan(0);

        // ----------------------------------------------------------------
        // (1) Data Maid UI/API: image protection, orphan DB chat preview & delete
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
            `Data Maid must flag only ${orphanCharDir}/${orphanChatName}.jsonl and protect default_Seraphina/live-beacon-chat.jsonl`,
        ).toEqual([`${orphanCharDir}/${orphanChatName}.jsonl`]);
        const orphanChatEntry = report.chats.find(item => item.parent === orphanCharDir && item.name === `${orphanChatName}.jsonl`);
        expect(orphanChatEntry).toBeTruthy();

        // Check Images category in rendered UI.
        const imagesCategory = maidDialog.locator('.dataMaidCategory').filter({
            has: page.locator('.dataMaidCategoryName', { hasText: /^\s*Images\s*$/ }),
        }).first();
        await imagesCategory.waitFor({ state: 'visible', timeout: 10_000 });
        await imagesCategory.locator('.inline-drawer-toggle').click();
        await expect(imagesCategory).toContainText(orphanImageName);
        await expect(imagesCategory).not.toContainText(referencedImageName);

        // Expand Chats category, preview orphan DB chat as JSONL text (200), and delete it (204).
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

        // Close Data Maid dialog.
        await page.keyboard.press('Escape');
        await expect(maidDialog).toBeHidden({ timeout: 10_000 });

        const chatRowsAfterDelete = readSqliteChatRows(server.dataRoot);
        expect(chatRowsAfterDelete.some(r => r.char_dir === orphanCharDir && r.name === orphanChatName)).toBe(false);
        expect(chatRowsAfterDelete.some(r => r.char_dir === 'default_Seraphina' && r.name === 'live-beacon-chat')).toBe(true);
        expect(existsSync(referencedImagePath)).toBe(true);

        // ----------------------------------------------------------------
        // (2) Storage Inspector UI/API: non-zero chats/presets, no sqlite double-count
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
        // (3) Settings reset in SQLite mode (204)
        // ----------------------------------------------------------------
        const markerPatchRes = await apiFetch(page, '/api/settings/patch', {
            method: 'POST',
            body: {
                operations: [{ op: 'add', path: '/power_user/e2e_reset_marker', value: 'before-reset' }],
            },
        });
        expect(markerPatchRes.status, `settings marker patch failed: ${markerPatchRes.text}`).toBe(200);
        expect(readSqliteSettings(server.dataRoot)?.power_user?.e2e_reset_marker).toBe('before-reset');

        const resetRes = await apiFetch(page, '/api/users/reset-settings', {
            method: 'POST',
            body: {},
        });
        expect(resetRes.status).toBe(204);
        const settingsAfterReset = readSqliteSettings(server.dataRoot);
        expect(settingsAfterReset).toBeTruthy();
        expect(settingsAfterReset.power_user?.e2e_reset_marker).toBeUndefined();
    });
});
