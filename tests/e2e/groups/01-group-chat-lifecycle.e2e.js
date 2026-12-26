import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    branchFromMessageViaUI,
    closeAnyOpenTopSettingsDrawer,
    createNewChatViaUI,
    editMessageViaUI,
    reloadAndAwait,
} from '../_lib/page.js';
import { onboardS3Page, reloadS3Page } from '../_lib/sync-s3.js';
import { openCharacterList } from '../_lib/ui-character.js';
import {
    openChatByName,
    openLanSyncPanel,
    generatePairingLink,
    acceptPairingLink,
    waitForBackendSync,
    clickSyncNow,
    setSyncSchedule,
    setSyncDeviceLabel,
    closeAllPopups,
} from '../_lib/sync.js';
import {
    openMergeDialogViaUI,
    addSourceToMerge,
    submitMergeDialog,
    takeStepScreenshot,
} from '../_lib/ui-chat-merge-split.js';
import {
    writeCharacterPng,
    seedThreeCartographers,
    createGroupViaApi,
    openGroupForChat,
    sendUserAndAwaitGroupTurn,
    clickDisableMemberInUI,
    clickEnableMemberInUI,
    chatCompletionRequestsSince,
    readGroupChatOnDisk,
    listGroupsOnDisk,
    switchGroupChatViaUI,
    exportGroupChatViaUI,
    importGroupChatViaUI,
    closePastChatsPopup,
    ensureMessageInView,
} from './_helpers.js';

async function bootGroupScenario(scope, { scenarioId, scriptedReplies, seedTrio = true }) {
    const mock = await startMockLLM({ scriptedReplies });
    const server = await startServer({ scope, batchKey: 'groups', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    const trio = seedTrio ? seedThreeCartographers(server.dataRoot) : null;
    return { server, mock, trio };
}

async function directorPicksSpeaker(page, { userText, memberName, timeoutMs = 120_000 }) {
    const lengthBefore = await page.evaluate(() => window.Luker.getContext().chat?.length || 0);

    const wrapperDonePromise = page.evaluate((to) => new Promise((resDone, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('group wrapper timeout')), to);
        const handler = (payload) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.GROUP_WRAPPER_FINISHED, handler); } catch { /* ignore */ }
            resDone(payload);
        };
        ctx.eventSource.on(ctx.eventTypes.GROUP_WRAPPER_FINISHED, handler);
    }), timeoutMs);

    await page.evaluate(async ({ user, name }) => {
        const ctx = window.Luker.getContext();
        await ctx.executeSlashCommandsWithOptions(`/send ${user.replace(/\n/g, ' ')} | /trigger await=true ${name}`);
    }, { user: userText, name: memberName });

    await wrapperDonePromise;

    const messages = await page.evaluate((startAt) => {
        const ctx = window.Luker.getContext();
        const all = ctx.chat || [];
        return all.slice(startAt).map(m => ({
            name: m.name,
            is_user: !!m.is_user,
            is_system: !!m.is_system,
            mes: m.mes,
            original_avatar: m.original_avatar,
        }));
    }, lengthBefore);

    return { messages, lengthBefore };
}

// 5 turns * 3 members = 15 scripted replies anchored to recognizable RP lines
// for byte-for-byte equivalence checks across restart, branch, and export/import.
const PERSIST_BRANCH_REPLIES = [
    '*Ash sets the chart flat and traces an arc from the gull rocks inward.* "First bell came in clean. The breakers are reading as they should for the first half of the swallow."',
    '*Rhonin stamps the rime off the door-sill and crosses to the rail.* "Inner cove is quiet — the gate watchmen sent no runner; I would call it nominal."',
    '*Kestrel uncoils a fresh stub of charcoal and squints south.* "Two flares from the south pier, both steady. No third — pilot is keeping his line."',
    '*Ash adjusts the lantern wick a quarter turn.* "The second bell shifted earlier than last week — I will note the offset on the chart."',
    '*Rhonin grunts and writes a single mark in his night ledger.* "Mark the wind too; it is dropping to a half-cant on the seaward side."',
    '*Kestrel sketches a quick line under her flare count.* "Pilot just put up a fourth flare — that is not the steady-two pattern. He is asking for confirmation."',
    '*Ash flattens the outer chart beside the inner.* "Third bell. The amplitude is past five but the period is holding — slow swallow, not surge."',
    '*Rhonin opens the spare oil flask and tops the lantern without looking.* "Then we hold the watch. I would not pull anyone from the cove for a five."',
    '*Kestrel rises onto the balls of her feet, charcoal still in her teeth.* "Fourth flare returned the steady-two. He is satisfied — for now."',
    '*Ash sets a second knuckle on the chart, holding a faint pencil arc in place.* "Fourth bell — three shadows past the gull rocks, north-running."',
    '*Rhonin lowers his voice without lowering his head.* "Drifters, then. Skiffs. They came earlier than last cycle by a half-hour."',
    '*Kestrel uncrosses her arms and picks up the brass spyglass.* "I count three small hulls — no escort. They are running blind under the slow swallow."',
    '*Ash closes the chart, folding it twice along the well-worn crease.* "We log the count and the bell offsets. The cove gate has them; let the morning shift walk the inner ring."',
    '*Rhonin signs the night ledger with a small triangle, his standard mark for nominal-with-drifters.* "Walked. Lantern stays trimmed; oil is good for another six hours."',
    '*Kestrel folds her charcoal sketch into her coat and lets out a slow breath.* "Then the watch is held. I would like a cup of something hot before the fifth bell."',
];

const RENAME_AVATAR = 'default_Seraphina.png';
const RENAME_HEADER = {
    user_name: 'Archivist',
    character_name: '',
    unknown_header: { retained: ['渡口', { exact: true }] },
    chat_metadata: { note_prompt: 'Moonlit reeds', unknown: { nested: [null, false, '🌙'] } },
};
const RENAME_IMPORTED = [
    { name: 'Seraphina', is_user: false, is_system: false, mes: 'Across the ford: 渡口 🌙 \\ reeds.', send_date: '2026-01-02T03:04:06Z', extra: { unknown: { a: [1, null, false] } }, unknown_message: ['kept'] },
    { name: 'User', is_user: true, is_system: false, mes: 'Keep "every" word.\nAnd this line.', send_date: '2026-01-02T03:04:07Z', extra: { retained: { b: 2 } } },
];

const observe = promise => promise.then(value => ({ value }), error => ({ error }));
async function observed(promise) {
    const result = await promise;
    if (result.error) throw result.error;
    return result.value;
}
const readUserBytes = (server, relative) => {
    const file = resolve(server.dataRoot, 'default-user', relative);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
};
const storedGroupJsonl = (server, id) => {
    const raw = readUserBytes(server, `group chats/${id}.jsonl`);
    return raw === null ? null : raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
};
const storedGroupDefinition = (server, id) => JSON.parse(readUserBytes(server, `groups/${id}.json`));
const storedPinnedChats = server => {
    const value = JSON.parse(readUserBytes(server, 'settings.json')).accountStorage?.pinnedChats;
    return value === undefined ? null : JSON.parse(value);
};
const welcomeGroupRow = (page, id) => page.locator(`.recentChat.group[data-file="${id}"]`);
const pastChatRow = (page, id) => page.locator('.select_chat_block_wrapper').filter({
    has: page.locator('.select_chat_block_filename', { hasText: new RegExp(`^\\s*${RegExp.escape(id)}(\\.jsonl)?\\s*$`) }),
});

async function liveGroupState(page, id = null) {
    return page.evaluate(async targetId => {
        const context = window.Luker.getContext();
        const script = await import('/script.js');
        const target = { is_group: true, id: targetId ?? context.getCurrentChatId() };
        return JSON.parse(JSON.stringify({
            groupId: context.groupId,
            owner: context.groups.find(group => group.id === context.groupId),
            id: context.getCurrentChatId(),
            messages: context.chat,
            metadata: context.chatMetadata,
            messageSnapshot: script.getChatMessageSnapshot(target),
            metadataSnapshot: script.getChatMetadataSnapshot(target),
        }));
    }, id);
}

async function livePinnedChats(page) {
    return page.evaluate(async () => {
        const { accountStorage } = await import('/scripts/util/AccountStorage.js');
        const value = accountStorage.getItem('pinnedChats');
        return value === null ? null : JSON.parse(value);
    });
}

async function runRenameScenario(resources, browser, info, body) {
    const devices = [];
    const jobs = [];
    const network = [];
    const records = [];
    const failures = [];
    const scope = {
        records,
        response(page, endpoint) {
            const job = observe((async () => await page.waitForResponse(response => new URL(response.url()).pathname === endpoint))());
            jobs.push(job);
            return job;
        },
        async device(label) {
            const server = await startServer({
                scope: resources,
                batchKey: 'sync',
                scenarioId: `rename-${label}-${randomBytes(6).toString('hex')}`,
                onboarding: true,
                extraConfig: { listen: true, securityOverride: true, whitelistMode: false },
            });
            const device = { server, label, runtimes: [server.execArgv] };
            devices.push(device);
            device.context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } });
            device.page = await device.context.newPage();
            device.page.on('response', response => {
                if (!/^\/api\/(chats|groups|sync|settings)\//.test(new URL(response.url()).pathname)) return;
                const job = observe((async () => network.push({
                    label,
                    url: response.url(),
                    status: response.status(),
                    request: response.request().postData(),
                    body: await response.text(),
                }))());
                jobs.push(job);
            });
            expect(server.execArgv.includes('--jitless')).toBe(process.env.LUKER_SYNC_ACCEPTANCE_JITLESS === '1');
            await onboardS3Page(device.page, server.baseURL);
            return device;
        },
        async record(label, device, id) {
            records.push({
                label,
                live: await liveGroupState(device.page, id),
                stored: storedGroupJsonl(device.server, id),
                owner: storedGroupDefinition(device.server, (await liveGroupState(device.page)).groupId),
            });
        },
    };
    try {
        await body(scope);
    } catch (error) {
        failures.push(error);
    } finally {
        const closed = await Promise.allSettled(devices.filter(d => d.context).map(d => d.context.close()));
        const settled = await Promise.all(jobs);
        const files = devices.map(d => {
            const directory = resolve(d.server.dataRoot, 'default-user', 'group chats');
            return {
                label: d.label,
                runtimes: d.runtimes,
                pins: storedPinnedChats(d.server),
                files: existsSync(directory)
                    ? Object.fromEntries(readdirSync(directory).filter(n => n.endsWith('.jsonl')).map(n => [n, readFileSync(resolve(directory, n), 'utf8')]))
                    : {},
            };
        });
        await info.attach('rename-evidence', {
            body: JSON.stringify({
                files,
                records,
                network,
                failures: failures.map(e => e.stack),
                observerErrors: settled.filter(r => r.error).map(r => r.error.message),
            }, null, 2),
            contentType: 'application/json',
        });
        await Promise.all(devices.map(d => info.attach(`${d.label}.log`, { body: d.server.outputEpochs.join('\n'), contentType: 'text/plain' })));
        failures.push(...closed.filter(r => r.status === 'rejected').map(r => r.reason));
    }
    if (failures.length) throw new AggregateError(failures, 'Rename scenario failed', { cause: failures[0] });
}

async function sendRenameCommand(page, text) {
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#send_textarea').fill(text);
    await page.locator('#send_textarea').press('Enter');
}

async function flushRenameBaseline(page) {
    const completed = `Rename baseline saved ${randomBytes(6).toString('hex')}`;
    await sendRenameCommand(page, `/forcesave | /echo ${completed}`);
    await expect(page.locator('.toast', { hasText: completed })).toBeVisible();
}

async function openRenameManager(page) {
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#options_button').click();
    await page.locator('#option_select_chat').click();
    await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
}

async function closeRenameManager(page) {
    await page.locator('#select_chat_cross').click();
    await expect(page.locator('#shadow_select_chat_popup')).toBeHidden();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#shadow_select_chat_popup')).display === 'none');
}

async function selectRenameGroup(page, id) {
    await openCharacterList(page);
    await page.locator(`#rm_print_characters_block .group_select[data-grid="${id}"]`).click();
    await page.waitForFunction(targetId => window.Luker.getContext().groupId === targetId && !!window.Luker.getContext().chatMetadata.integrity, id);
    await closeAnyOpenTopSettingsDrawer(page);
}

async function createRenameGroup(scope, device) {
    const page = device.page;
    await openCharacterList(page);
    await page.locator('#rm_button_group_chats').click();
    await page.locator('#rm_group_chat_name').fill('Ford Watch');
    await page.locator('#rm_group_add_members .group_member').filter({ has: page.locator(`img[title="${RENAME_AVATAR}"]`) }).locator('[data-action="add"]').click();
    const created = scope.response(page, '/api/groups/create');
    await page.locator('#rm_group_submit').click();
    const response = await observed(created);
    expect(response.ok()).toBe(true);
    const { id } = await response.json();
    await expect(page.locator('.toast-success', { hasText: 'Group Created' })).toBeVisible();
    await selectRenameGroup(page, id);
    await expect(page.locator('#chat .mes[mesid="0"] .mes_text')).not.toBeEmpty();
    return id;
}

async function importRenameChat(scope, page) {
    await openRenameManager(page);
    const response = scope.response(page, '/api/chats/group/import');
    await page.locator('#chat_import_file').setInputFiles({
        name: 'full-rename-import.jsonl',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from([RENAME_HEADER, ...RENAME_IMPORTED].map(v => JSON.stringify(v)).join('\n')),
    });
    const actual = await observed(response);
    expect(actual.ok()).toBe(true);
    const { res: id } = await actual.json();
    await expect(pastChatRow(page, id)).toHaveCount(1);
    await closeRenameManager(page);
    await openChatByName(page, id);
    return id;
}

async function renameFromManager(scope, device, from, to, { conflict = false } = {}) {
    const page = device.page;
    await openRenameManager(page);
    await pastChatRow(page, from).locator('.renameChatButton').click();
    const dialog = page.locator('dialog.popup[open]').last();
    await dialog.locator('.popup-input').fill(to);
    const response = scope.response(page, '/api/chats/rename-atomic');
    await dialog.locator('.popup-button-ok').click();
    const actual = await observed(response);
    if (conflict) {
        expect(actual.status()).toBe(409);
        const error = page.locator('dialog.popup[open]', { hasText: 'Chat was not renamed' });
        await expect(error).toBeVisible();
        await error.locator('.popup-button-ok').click();
    } else {
        expect(actual.ok()).toBe(true);
        const acknowledged = await actual.json();
        expect(acknowledged.sanitizedFileName).toBe(to.replaceAll('?', ''));
        await expect(pastChatRow(page, acknowledged.sanitizedFileName)).toHaveCount(1);
    }
    await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
    await closeRenameManager(page);
    return actual;
}

async function renameFromWelcome(scope, device, from, to, { conflict = false } = {}) {
    const page = device.page;
    await welcomeGroupRow(page, from).locator('.renameChat').click();
    const dialog = page.locator('dialog.popup[open]').last();
    await dialog.locator('.popup-input').fill(to);
    const response = scope.response(page, '/api/chats/rename-atomic');
    await dialog.locator('.popup-button-ok').click();
    const actual = await observed(response);
    if (conflict) {
        expect(actual.status()).toBe(409);
        const error = page.locator('dialog.popup[open]', { hasText: 'Chat was not renamed' });
        await expect(error).toBeVisible();
        await error.locator('.popup-button-ok').click();
    } else {
        expect(actual.ok()).toBe(true);
        expect(await actual.json()).toEqual({
            ok: true,
            sanitizedFileName: 'PinnedFord',
            oldFileName: from,
            newFileName: 'PinnedFord',
            updatedGroup: expect.objectContaining({
                chats: expect.arrayContaining(['PinnedFord']),
            }),
            updatedCharacterChat: null,
        });
        await expect(welcomeGroupRow(page, 'PinnedFord')).toBeVisible();
    }
}

async function assertRenameComplete(scope, device, id) {
    await expect.poll(async () => (await liveGroupState(device.page, id)).messageSnapshot).toEqual(storedGroupJsonl(device.server, id).slice(1));
    await scope.record('before-metadata-synchronization', device, id);
    await flushRenameBaseline(device.page);
    await expect.poll(async () => storedGroupDefinition(device.server, (await liveGroupState(device.page)).groupId).date_last_chat)
        .toBe((await liveGroupState(device.page)).owner.date_last_chat);
    const actual = await liveGroupState(device.page, id);
    const file = storedGroupJsonl(device.server, id);
    expect(actual.messages).toEqual(file.slice(1));
    expect(actual.metadataSnapshot).toEqual(file[0].chat_metadata);
    expect(actual.metadata.integrity).toBe(file[0].chat_metadata.integrity);
    await scope.record('complete', device, id);
    return file;
}

test.describe('group chat lifecycle: rotation, membership, director, merge, persistence, and export', () => {
    test('LIST activation rotates Ash -> Rhonin -> Kestrel in order with SWAP isolation', async ({ resources, page }) => {
        const replies = [
            '*Ash flicks one knuckle along the chart toward the gull rocks.* "The third bell\'s breaker came in flat, which means the slow swallow is shaping under it. We watch — we do not move the lantern."',
            '*Rhonin sets his palm on the rail and tilts his ear toward the cove.* "Flat breakers and a dry north wind. I would have the chart over here, Ash; the cove gate read three drifters past the third stone tonight, and that is one too many."',
            '*Kestrel sketches a quick arc on her scrap of paper, charcoal whispering.* "South flares are steady twos and threes — no escort pattern. If the drifters are inside the cove, they came without a pilot, and I do not know any skiff that risks the inner channel blind."',
        ];
        const { server, mock, trio } = await bootGroupScenario(resources, { scenarioId: 'rotation', scriptedReplies: replies });
        try {
            await awaitMainUI(page, server.baseURL);

            const loadedNames = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters || []).map(c => c?.name).filter(Boolean);
            });
            for (const c of trio) {
                expect(loadedNames, `character ${c.name} should have been loaded from disk`).toContain(c.name);
            }

            const group = await createGroupViaApi(page, {
                name: 'Bryn Headland Watch',
                members: trio.map(c => c.avatar),
                activation_strategy: 1,
                generation_mode: 0,
            });
            const chatId = group.chat_id;
            expect(group.id, 'group id should be set').toBeTruthy();
            expect(group.members, 'group members should equal the three seeded avatars').toEqual(trio.map(c => c.avatar));

            await openGroupForChat(page, group.id);

            const reqBefore = mock.requests.length;
            const turn = await sendUserAndAwaitGroupTurn(page, 'The third bell has rung. What do each of you read from the cove?');

            const userMsgs = turn.messages.filter(m => m.is_user && !m.is_system);
            const asstMsgs = turn.messages.filter(m => !m.is_user && !m.is_system);
            expect(userMsgs, 'exactly one user message should have been appended').toHaveLength(1);
            expect(asstMsgs, 'rotation should produce one assistant message per group member').toHaveLength(trio.length);

            const speakerOrder = asstMsgs.map(m => m.name);
            expect(speakerOrder, 'each member should speak exactly once in the configured rotation order')
                .toEqual(trio.map(c => c.name));

            for (let i = 0; i < trio.length; i++) {
                expect(asstMsgs[i].mes, `assistant ${i} (${trio[i].name}) should hold the scripted reply verbatim`).toBe(replies[i]);
            }

            const turnReqs = chatCompletionRequestsSince(mock.requests, reqBefore);
            expect(turnReqs, 'expected one chat-completion request per drafted member').toHaveLength(trio.length);

            for (let i = 0; i < trio.length; i++) {
                const character = trio[i];
                const body = turnReqs[i]?.body || {};
                const flat = JSON.stringify(body.messages ?? []);
                expect(flat, `request ${i} should reference ${character.name}'s description`).toContain(character.description);
                for (let j = 0; j < trio.length; j++) {
                    if (i === j) continue;
                    expect(flat, `request ${i} (${character.name}) must not leak ${trio[j].name}'s description (SWAP mode)`)
                        .not.toContain(trio[j].description);
                }
            }

            const onDisk = readGroupChatOnDisk(server.dataRoot, chatId);
            expect(onDisk.header, 'group chat file must start with a chat_metadata header').toBeTruthy();
            const firstUserIdx = onDisk.messages.findIndex(m => m.is_user);
            expect(firstUserIdx, 'a user message should be present in the persisted log').toBeGreaterThanOrEqual(0);
            const turnSlice = onDisk.messages.slice(firstUserIdx);
            const diskUsers = turnSlice.filter(m => m.is_user);
            const diskAssts = turnSlice.filter(m => !m.is_user && !m.is_system);
            expect(diskUsers, 'one persisted user message in the turn slice').toHaveLength(1);
            expect(diskAssts, 'three persisted assistant messages, one per member').toHaveLength(3);
            expect(diskAssts.map(m => m.name), 'persisted assistant order matches member-list order')
                .toEqual(trio.map(c => c.name));
        } finally {
            await mock.stop();
        }
    });

    test('disabling member 2 removes them from rotation and re-enabling restores it', async ({ resources, page }) => {
        const replies = [
            '*Ash sets the chart flat with a knuckle.* "Third bell already? I have only finished the inner half."',
            '*Rhonin grunts approval and slides the inkpot her way.* "Then we mark the inner half tonight and walk the outer at first light."',
            '*Kestrel nods, charcoal hovering over the paper.* "I will keep watch on the south flares while you both write."',
            '*Ash sets the cap back on the inkpot and exhales.* "Outer half then; the third bell shifted earlier than last week."',
            '*Kestrel angles the lantern an inch toward the cove.* "South flares went steady twos again — I will mark them with the time."',
            '*Ash stands, knees popping, and unrolls the outer chart.* "Here, then — let us walk the cove gate before the tide turns."',
            '*Rhonin takes the lantern from its hook without comment.* "Bring the brass spyglass; the mist is thicker on the seaward side tonight."',
            '*Kestrel folds her charcoal sketch into her coat.* "I will catch up — I am marking the last flare cluster."',
        ];
        const { server, mock, trio } = await bootGroupScenario(resources, { scenarioId: 'disable', scriptedReplies: replies });
        try {
            await awaitMainUI(page, server.baseURL);
            const group = await createGroupViaApi(page, {
                name: 'Bryn Headland Watch',
                members: trio.map(c => c.avatar),
                activation_strategy: 1,
                generation_mode: 0,
            });
            await openGroupForChat(page, group.id);

            const r1 = await sendUserAndAwaitGroupTurn(page, 'Status check before the inner chart is finished.');
            const round1Speakers = r1.messages.filter(m => !m.is_user && !m.is_system).map(m => m.name);
            expect(round1Speakers, 'round 1 should rotate through all three members').toEqual(trio.map(c => c.name));

            await clickDisableMemberInUI(page, group.id, trio[1].name);

            const r2 = await sendUserAndAwaitGroupTurn(page, 'Status check after the inner chart is finished.');
            const round2Speakers = r2.messages.filter(m => !m.is_user && !m.is_system).map(m => m.name);
            expect(round2Speakers, 'disabled Rhonin should not be drafted').not.toContain(trio[1].name);
            expect(round2Speakers, 'remaining members should still rotate in order')
                .toEqual([trio[0].name, trio[2].name]);

            await clickEnableMemberInUI(page, group.id, trio[1].name);

            const r3 = await sendUserAndAwaitGroupTurn(page, 'Status check before the cove walk.');
            const round3Speakers = r3.messages.filter(m => !m.is_user && !m.is_system).map(m => m.name);
            expect(round3Speakers, 're-enabling Rhonin should restore the full rotation order')
                .toEqual(trio.map(c => c.name));
        } finally {
            await mock.stop();
        }
    });

    test('director mode picks member 1 (Ash) then member 3 (Kestrel) with SWAP prompt isolation', async ({ resources, page }) => {
        const replies = [
            '*Ash anchors the chart corner with the brass spyglass and reads aloud.* "Inner half is mapped — three breakers north of the gull rocks, two south. The slow swallow is forming."',
            '*Kestrel sketches a quick arc on a fresh corner of paper.* "South pier just put up a fourth flare. That is one beyond the steady-twos. The pilot wants confirmation before the next bell."',
        ];
        const { server, mock, trio } = await bootGroupScenario(resources, { scenarioId: 'director', scriptedReplies: replies });
        try {
            await awaitMainUI(page, server.baseURL);

            const group = await createGroupViaApi(page, {
                name: 'Bryn Headland Watch (Director)',
                members: trio.map(c => c.avatar),
                activation_strategy: 2,
                generation_mode: 0,
            });
            await openGroupForChat(page, group.id);

            const reqsAtStart = mock.requests.length;

            const member1 = trio[0];
            const t1 = await directorPicksSpeaker(page, {
                userText: 'Director call — Ash, take the chart. Read me the inner half before the next bell.',
                memberName: member1.name,
            });
            const t1Users = t1.messages.filter(m => m.is_user && !m.is_system);
            const t1Assts = t1.messages.filter(m => !m.is_user && !m.is_system);
            expect(t1Users, 'director turn 1 should append exactly one user message').toHaveLength(1);
            expect(t1Assts, 'director turn 1 must produce exactly one assistant message (force_chid isolates the chosen member)').toHaveLength(1);
            expect(t1Assts[0].name, 'turn 1 speaker must be Ash (member 1) as nominated by /trigger').toBe(member1.name);
            expect(t1Assts[0].mes, 'turn 1 body must be the first scripted reply verbatim').toBe(replies[0]);

            const t1Reqs = chatCompletionRequestsSince(mock.requests, reqsAtStart);
            expect(t1Reqs, 'turn 1 should make exactly one chat-completion request').toHaveLength(1);
            const t1Flat = JSON.stringify(t1Reqs[0]?.body?.messages ?? []);
            expect(t1Flat, 'turn 1 prompt must reference Ash\'s description').toContain(member1.description);
            for (let i = 1; i < trio.length; i++) {
                expect(t1Flat, `turn 1 (Ash) must not leak ${trio[i].name}'s description (SWAP mode + director isolates speakers)`)
                    .not.toContain(trio[i].description);
            }

            const reqsAfterT1 = mock.requests.length;

            const member3 = trio[2];
            const t2 = await directorPicksSpeaker(page, {
                userText: 'Director call — Kestrel, what did the pier flares say?',
                memberName: member3.name,
            });
            const t2Users = t2.messages.filter(m => m.is_user && !m.is_system);
            const t2Assts = t2.messages.filter(m => !m.is_user && !m.is_system);
            expect(t2Users, 'director turn 2 should append exactly one user message').toHaveLength(1);
            expect(t2Assts, 'director turn 2 must produce exactly one assistant message').toHaveLength(1);
            expect(t2Assts[0].name, 'turn 2 speaker must be Kestrel (member 3) as nominated by /trigger').toBe(member3.name);
            expect(t2Assts[0].mes, 'turn 2 body must be the second scripted reply verbatim').toBe(replies[1]);

            const t2Reqs = chatCompletionRequestsSince(mock.requests, reqsAfterT1);
            expect(t2Reqs, 'turn 2 should make exactly one chat-completion request').toHaveLength(1);
            const t2Flat = JSON.stringify(t2Reqs[0]?.body?.messages ?? []);
            expect(t2Flat, 'turn 2 prompt must reference Kestrel\'s description').toContain(member3.description);
            expect(t2Flat, 'turn 2 (Kestrel) must not leak Ash\'s description (SWAP mode + director isolates speakers)')
                .not.toContain(trio[0].description);
            expect(t2Flat, 'turn 2 (Kestrel) must not leak Rhonin\'s description (SWAP mode + director isolates speakers)')
                .not.toContain(trio[1].description);

            const memberTwo = trio[1];
            const allMessagesFromStart = await page.evaluate((startAt) => {
                const ctx = window.Luker.getContext();
                return (ctx.chat || []).slice(startAt).map(m => ({
                    name: m.name,
                    is_user: !!m.is_user,
                    is_system: !!m.is_system,
                }));
            }, 0);
            const rhoninAssistantTurns = allMessagesFromStart.filter(
                m => !m.is_user && !m.is_system && m.name === memberTwo.name,
            );
            expect(
                rhoninAssistantTurns.length,
                `member 2 (${memberTwo.name}) was never picked by the director; only the seeded greeting should carry their name`,
            ).toBeLessThanOrEqual(1);

            const onDisk = readGroupChatOnDisk(server.dataRoot, group.chat_id);
            const diskAssts = onDisk.messages.filter(m => !m.is_user && !m.is_system);
            const m1Drafted = diskAssts.filter(m => m.name === member1.name && m.mes === replies[0]);
            const m3Drafted = diskAssts.filter(m => m.name === member3.name && m.mes === replies[1]);
            expect(m1Drafted, 'Ash\'s director-driven reply must be persisted to the group chat jsonl').toHaveLength(1);
            expect(m3Drafted, 'Kestrel\'s director-driven reply must be persisted to the group chat jsonl').toHaveLength(1);
        } finally {
            await mock.stop();
        }
    });

    test('two group chats merge in chosen order A then B with all messages preserved', async ({ resources, page }) => {
        const replies = [
            '*Ash steadies the chart against the breeze.* "Reply A1-Ash: the swell is reading two and a half."',
            '*Rhonin sets the lantern bracket back into its groove.* "Reply A1-Rhonin: inner cove is quiet."',
            '*Ash chalks a tally beside the south flare count.* "Reply A2-Ash: that holds for the second bell."',
            '*Rhonin closes the night ledger over a damp page.* "Reply A2-Rhonin: I will sign for the watch."',
            '*Ash unrolls the outer chart and weighs its corners.* "Reply B1-Ash: pilot signals are steady."',
            '*Rhonin pours a careful measure of oil into the lantern.* "Reply B1-Rhonin: oil holds for six more hours."',
            '*Ash sets the brass spyglass back beside the rail.* "Reply B2-Ash: three skiffs north of the gulls."',
            '*Rhonin folds the ledger and tucks it under the coat.* "Reply B2-Rhonin: hold the watch through the fifth bell."',
        ];
        const { server, mock } = await bootGroupScenario(resources, {
            scenarioId: 'group-merge',
            scriptedReplies: replies,
            seedTrio: false,
        });
        const members = [
            {
                avatar: 'ash-merge.png',
                name: 'Ash Cartographer',
                description: 'Wind-bitten cartographer who has spent twelve seasons mapping the Bryn reefs.',
                personality: 'Observant, dry-witted, slow to anger.',
                scenario: 'Two watchers share the Bryn headland lantern through the long autumn nights.',
                first_mes: '*Ash unrolls the chart with a knuckle and weighs the corner with a brass spyglass.* "The reef is still settling. Sit — there will be plenty to read before dawn."',
                system_prompt: 'You are Ash Cartographer. Stay in scene. One to three paragraphs. Sign nothing.',
            },
            {
                avatar: 'rhonin-merge.png',
                name: 'Rhonin Warden',
                description: 'Coastal warden of the inner cove. Late forties, greying beard.',
                personality: 'Quiet, exacting. Never raises his voice.',
                scenario: 'Two watchers share the Bryn headland lantern through the long autumn nights.',
                first_mes: '*Rhonin stamps the salt from his boots at the threshold and nods without breaking stride.* "Inner cove was unsettled at the third bell. I would value the chart\'s opinion before I write the night log."',
                system_prompt: 'You are Rhonin Warden. Stay in scene. One to three paragraphs. Sign nothing.',
            },
        ];
        for (const m of members) {
            writeCharacterPng({ dataRoot: server.dataRoot, avatarFile: m.avatar, card: m });
        }
        try {
            await awaitMainUI(page, server.baseURL);

            const group = await createGroupViaApi(page, {
                name: 'Bryn Headland Watch (merge)',
                members: members.map(m => m.avatar),
                activation_strategy: 1,
                generation_mode: 0,
            });
            expect(group.id, 'group should be created').toBeTruthy();
            const groupId = group.id;
            const chatAId = group.chat_id;
            await openGroupForChat(page, groupId);

            await page.waitForFunction(
                (n) => document.querySelectorAll('#chat .mes').length >= n,
                members.length,
                { timeout: 15_000 },
            );

            await sendUserAndAwaitGroupTurn(page, 'Turn A1: hold the lantern through the first watch.');
            await sendUserAndAwaitGroupTurn(page, 'Turn A2: what shall we mark for the second bell?');

            const aLen = await page.evaluate(() => window.Luker.getContext().chat?.length || 0);
            expect(aLen, `chat A should hold greetings+user+replies; got ${aLen}`).toBe(8);

            await createNewChatViaUI(page);
            const chatBId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            expect(chatBId, 'chat B should have a fresh chat id').toBeTruthy();
            expect(chatBId).not.toBe(chatAId);
            await page.waitForFunction(
                (n) => document.querySelectorAll('#chat .mes').length >= n,
                members.length,
                { timeout: 15_000 },
            );

            await sendUserAndAwaitGroupTurn(page, 'Turn B1: read the south flares while I trim the wick.');
            await sendUserAndAwaitGroupTurn(page, 'Turn B2: log the skiffs north of the gull rocks.');

            const bLen = await page.evaluate(() => window.Luker.getContext().chat?.length || 0);
            expect(bLen, `chat B should hold greetings+user+replies; got ${bLen}`).toBe(8);
            await takeStepScreenshot(page, '20-group-two-chats-ready');

            const aDisk = readGroupChatOnDisk(server.dataRoot, chatAId);
            const bDisk = readGroupChatOnDisk(server.dataRoot, chatBId);
            expect(aDisk.messages, `disk A should have ${aLen} messages`).toHaveLength(aLen);
            expect(bDisk.messages, `disk B should have ${bLen} messages`).toHaveLength(bLen);

            await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                window.__mergedSignal = { resolved: false, payload: null };
                const handler = (data) => {
                    try { ctx.eventSource.removeListener(ctx.eventTypes.CHAT_MERGED, handler); } catch { /* ignore */ }
                    window.__mergedSignal.resolved = true;
                    window.__mergedSignal.payload = data || null;
                };
                ctx.eventSource.on(ctx.eventTypes.CHAT_MERGED, handler);
            });

            const dialog = await openMergeDialogViaUI(page);
            await addSourceToMerge(page, dialog, chatAId);
            await addSourceToMerge(page, dialog, chatBId);
            await takeStepScreenshot(page, '21-group-merge-dialog-two-sources');

            const mergedName = 'group-merged';
            await submitMergeDialog(page, dialog, mergedName, { awaitNavigation: false });
            await page.waitForFunction(() => window.__mergedSignal?.resolved === true, null, { timeout: 30_000 });
            const mergedPayload = await page.evaluate(() => window.__mergedSignal?.payload || null);
            expect(mergedPayload?.target, 'CHAT_MERGED payload should carry the new chat id').toBe(mergedName);
            expect(mergedPayload?.isGroup, 'CHAT_MERGED payload should mark this as a group merge').toBe(true);
            expect(mergedPayload?.groupId, 'CHAT_MERGED payload should echo the source group id').toBe(groupId);
            await takeStepScreenshot(page, '22-group-merged-event-fired');

            const groupChatsDir = resolve(server.dataRoot, 'default-user', 'group chats');
            const files = readdirSync(groupChatsDir).filter(f => f.endsWith('.jsonl'));
            expect(files, `expected source A still present; got ${JSON.stringify(files)}`)
                .toContain(`${chatAId}.jsonl`);
            expect(files, `expected source B still present; got ${JSON.stringify(files)}`)
                .toContain(`${chatBId}.jsonl`);
            expect(files, `expected merged file written; got ${JSON.stringify(files)}`)
                .toContain(`${mergedName}.jsonl`);

            const mergedRaw = readFileSync(resolve(groupChatsDir, `${mergedName}.jsonl`), 'utf-8');
            const mergedLines = mergedRaw.trim().split('\n');
            expect(
                mergedLines,
                `expected 1 header + ${aLen + bLen} messages; got ${mergedLines.length}`,
            ).toHaveLength(1 + aLen + bLen);
            const mergedBody = mergedLines.slice(1).map(l => JSON.parse(l));

            for (let i = 0; i < aLen; i++) {
                expect(mergedBody[i].mes, `merged[${i}].mes should equal disk A[${i}].mes`)
                    .toBe(aDisk.messages[i].mes);
                expect(mergedBody[i].is_user, `merged[${i}].is_user should equal disk A[${i}].is_user`)
                    .toBe(!!aDisk.messages[i].is_user);
            }
            for (let i = 0; i < bLen; i++) {
                expect(mergedBody[aLen + i].mes, `merged[${aLen + i}].mes should equal disk B[${i}].mes`)
                    .toBe(bDisk.messages[i].mes);
                expect(mergedBody[aLen + i].is_user, `merged[${aLen + i}].is_user should equal disk B[${i}].is_user`)
                    .toBe(!!bDisk.messages[i].is_user);
            }

            const mergedMesBodies = new Set(mergedBody.map(m => m.mes));
            for (const prompt of [
                'Turn A1: hold the lantern through the first watch.',
                'Turn A2: what shall we mark for the second bell?',
                'Turn B1: read the south flares while I trim the wick.',
                'Turn B2: log the skiffs north of the gull rocks.',
            ]) {
                expect(mergedMesBodies.has(prompt), `merged body should carry user prompt "${prompt}"`).toBe(true);
            }
            for (const reply of replies) {
                expect(
                    mergedMesBodies.has(reply),
                    `merged body should carry scripted reply ${reply.slice(0, 40)}…`,
                ).toBe(true);
            }
        } finally {
            await mock.stop();
        }
    });

    test('5 turns persist across restart, branch copies a prefix, export/import round-trips', async ({ resources, page }) => {
        test.setTimeout(180_000);
        const { server, mock, trio } = await bootGroupScenario(resources, {
            scenarioId: 'persist-branch',
            scriptedReplies: PERSIST_BRANCH_REPLIES,
        });
        try {
            await awaitMainUI(page, server.baseURL);
            const group = await createGroupViaApi(page, {
                name: 'Bryn Headland Watch',
                members: trio.map(c => c.avatar),
                activation_strategy: 1,
                generation_mode: 0,
            });
            const groupId = group.id;
            const chatId = group.chat_id;
            expect(groupId, 'group should have been created via /api/groups/create').toBeTruthy();
            await openGroupForChat(page, groupId);

            const turnPrompts = [
                'The first bell has rung. Status across the cove?',
                'Second bell — any shift in wind or pier signals?',
                'Third bell. Read me the chart against what the south reports.',
                'Fourth bell. Movement north of the gull rocks; identify if you can.',
                'Fifth bell. We need a clean log before the morning shift.',
            ];
            for (const p of turnPrompts) {
                await sendUserAndAwaitGroupTurn(page, p);
            }

            const inMemoryBefore = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId?.(),
                    length: ctx.chat?.length,
                    messages: ctx.chat?.map(m => ({
                        name: m.name,
                        is_user: !!m.is_user,
                        is_system: !!m.is_system,
                        mes: m.mes,
                    })),
                };
            });
            const userCountBefore = inMemoryBefore.messages.filter(m => m.is_user && !m.is_system).length;
            const asstCountBefore = inMemoryBefore.messages.filter(m => !m.is_user && !m.is_system).length;
            expect(userCountBefore, 'should have 5 user turns').toBe(5);
            const expectedAsstBefore = 5 * trio.length + trio.length;
            expect(
                asstCountBefore,
                `should have ${expectedAsstBefore} assistant turns (5 × ${trio.length} from LIST-rotation + ${trio.length} seeded greetings)`,
            ).toBe(expectedAsstBefore);

            const diskBefore = readGroupChatOnDisk(server.dataRoot, chatId);
            expect(diskBefore.header, 'group chat jsonl should begin with the chat_metadata header').toBeTruthy();
            const diskUsersBefore = diskBefore.messages.filter(m => m.is_user && !m.is_system);
            const diskAsstsBefore = diskBefore.messages.filter(m => !m.is_user && !m.is_system);
            expect(diskUsersBefore, 'persisted user-message count should match in-memory before restart').toHaveLength(userCountBefore);
            expect(diskAsstsBefore, 'persisted assistant-message count should match in-memory before restart').toHaveLength(15 + trio.length);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);

            const groupsOnDiskAfter = listGroupsOnDisk(server.dataRoot);
            expect(groupsOnDiskAfter, 'the group json file should survive server restart').toContain(`${groupId}.json`);

            await openGroupForChat(page, groupId);
            await page.waitForFunction((wantLen) => {
                const ctx = window.Luker.getContext();
                return ctx.chat?.length >= wantLen;
            }, inMemoryBefore.length, { timeout: 15_000 });

            const inMemoryAfter = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId?.(),
                    length: ctx.chat?.length,
                    messages: ctx.chat?.map(m => ({
                        name: m.name,
                        is_user: !!m.is_user,
                        is_system: !!m.is_system,
                        mes: m.mes,
                    })),
                };
            });
            expect(inMemoryAfter.chatId, 'post-restart group chat id should match the pre-restart chat').toBe(chatId);
            expect(inMemoryAfter, 'post-restart chat length must match pre-restart chat length').toHaveLength(inMemoryBefore.length);
            for (let i = 0; i < inMemoryBefore.length; i++) {
                const before = inMemoryBefore.messages[i];
                const after = inMemoryAfter.messages[i];
                expect(after.name, `message ${i} speaker should match across restart`).toBe(before.name);
                expect(after.is_user, `message ${i} is_user flag should match across restart`).toBe(before.is_user);
                expect(after.mes, `message ${i} body should be preserved verbatim across restart`).toBe(before.mes);
            }

            const asstIndices = inMemoryAfter.messages
                .map((m, i) => ({ i, m }))
                .filter(({ m }) => !m.is_user && !m.is_system)
                .map(({ i }) => i);
            const branchAt = asstIndices[Math.floor(asstIndices.length / 2)];
            expect(typeof branchAt, 'branch anchor must be a real message index').toBe('number');
            const branchAtMes = inMemoryAfter.messages[branchAt].mes;

            const groupChatsBefore = readdirSync(
                resolve(server.dataRoot, 'default-user', 'group chats'),
            ).filter(f => f.endsWith('.jsonl'));
            await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                window.__branchSignal = { resolved: false, payload: null };
                const handler = (data) => {
                    try { ctx.eventSource.removeListener(ctx.eventTypes.CHAT_BRANCH_CREATED, handler); } catch { /* ignore */ }
                    window.__branchSignal.resolved = true;
                    window.__branchSignal.payload = data ?? 'event';
                };
                ctx.eventSource.on(ctx.eventTypes.CHAT_BRANCH_CREATED, handler);
            });
            await ensureMessageInView(page, branchAt);
            await branchFromMessageViaUI(page, branchAt, { timeoutMs: 30_000 });
            await page.waitForFunction(() => window.__branchSignal?.resolved === true, null, { timeout: 30_000 });

            await page.waitForFunction((origChat) => {
                const ctx = window.Luker.getContext();
                const cur = ctx.getCurrentChatId?.();
                return cur && cur !== origChat;
            }, chatId, { timeout: 15_000 });
            await page.waitForTimeout(500);

            const branchSnap = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    chatId: ctx.getCurrentChatId?.(),
                    length: ctx.chat?.length,
                    messages: ctx.chat?.map(m => ({
                        name: m.name,
                        is_user: !!m.is_user,
                        is_system: !!m.is_system,
                        mes: m.mes,
                    })),
                    metadata: ctx.chatMetadata,
                };
            });
            const branchChatId = branchSnap.chatId;
            expect(branchChatId, 'branch chat id must be different from the source chat id').not.toBe(chatId);
            expect(branchSnap.metadata?.main_chat, 'branch chat_metadata.main_chat must point back at the source chat').toBe(chatId);
            expect(
                branchSnap,
                `branch should hold prefix [0..${branchAt}]; got msgs=${JSON.stringify(branchSnap.messages.map(m => m.mes?.slice(0, 30)))}`,
            ).toHaveLength(branchAt + 1);
            expect(branchSnap.messages[branchAt].mes, 'branch anchor body must equal the source anchor body').toBe(branchAtMes);

            const groupOnDisk = JSON.parse(
                readFileSync(resolve(server.dataRoot, 'default-user', 'groups', `${groupId}.json`), 'utf8'),
            );
            expect(groupOnDisk.members, 'branch must not change the member list of the group').toEqual(trio.map(c => c.avatar));
            expect(groupOnDisk.chats, 'branch must register a second chat id under the group').toContain(branchChatId);
            expect(groupOnDisk.chats, 'branch must leave the original chat id registered under the group').toContain(chatId);

            const groupChatsAfter = readdirSync(
                resolve(server.dataRoot, 'default-user', 'group chats'),
            ).filter(f => f.endsWith('.jsonl'));
            expect(groupChatsAfter, 'a branch must produce a brand-new group chat jsonl on disk').toHaveLength(groupChatsBefore.length + 1);
            expect(groupChatsAfter, 'the original group chat jsonl must survive branch creation').toContain(`${chatId}.jsonl`);

            const sourceDiskAfterBranch = readGroupChatOnDisk(server.dataRoot, chatId);
            expect(
                sourceDiskAfterBranch.messages,
                'source group chat must NOT be truncated by the branch operation',
            ).toHaveLength(diskBefore.messages.length);

            await switchGroupChatViaUI(page, chatId);

            const exportedJsonl = await exportGroupChatViaUI(page, chatId);
            expect(typeof exportedJsonl, 'JSONL export download should produce a string body').toBe('string');

            const exportedLines = exportedJsonl.split('\n').filter(l => l.trim());
            expect(exportedLines.length, 'export should contain at least header + all messages').toBeGreaterThan(diskBefore.messages.length);
            const exportedParsed = exportedLines.map(l => JSON.parse(l));
            const exportedHeader = exportedParsed[0];
            const exportedMessages = exportedParsed.slice(1);
            expect(exportedHeader?.chat_metadata, 'exported JSONL must begin with the chat_metadata header').toBeTruthy();
            const exportedMesBodies = new Set(exportedMessages.map(m => m.mes));
            for (const reply of PERSIST_BRANCH_REPLIES) {
                expect(
                    exportedMesBodies.has(reply),
                    `exported jsonl should contain scripted reply ${reply.slice(0, 40)}…`,
                ).toBe(true);
            }
            for (const prompt of turnPrompts) {
                expect(
                    exportedMesBodies.has(prompt),
                    `exported jsonl should contain the user prompt "${prompt}"`,
                ).toBe(true);
            }

            const importedChatId = await importGroupChatViaUI(page, exportedJsonl, 'group-roundtrip.jsonl');
            expect(importedChatId, 'import must return the new chat id').toBeTruthy();
            await closePastChatsPopup(page);

            const importedPath = resolve(server.dataRoot, 'default-user', 'group chats', `${importedChatId}.jsonl`);
            expect(existsSync(importedPath), 'imported group chat jsonl must land on disk').toBe(true);

            const importedDisk = readGroupChatOnDisk(server.dataRoot, importedChatId);
            expect(
                importedDisk.messages,
                'imported jsonl message count must equal the source jsonl message count',
            ).toHaveLength(diskBefore.messages.length);
            const importedSpeakers = new Set(
                importedDisk.messages.filter(m => !m.is_user && !m.is_system).map(m => m.name),
            );
            for (const c of trio) {
                expect(importedSpeakers, `imported chat must preserve speaker name "${c.name}"`).toContain(c.name);
            }
            for (const reply of PERSIST_BRANCH_REPLIES) {
                const found = importedDisk.messages.find(m => m.mes === reply);
                expect(
                    found,
                    `imported jsonl should contain reply byte-for-byte: ${reply.slice(0, 40)}…`,
                ).toBeTruthy();
            }
        } finally {
            await mock.stop();
        }
    });
});

test.describe('group chat rename and LAN propagation', () => {
    test.describe.configure({ timeout: 240_000 });

    test('fresh group rename retains greeting through edit append history recent and restart', async ({ resources, browser }, info) => {
        await runRenameScenario(resources, browser, info, async scope => {
            const device = await scope.device('Fresh');
            const page = device.page;
            const group = await createRenameGroup(scope, device);
            const old = (await liveGroupState(page)).id;
            await flushRenameBaseline(page);
            await assertRenameComplete(scope, device, old);
            const original = storedGroupJsonl(device.server, old);
            await renameFromManager(scope, device, old, 'Ford?Path');
            const id = 'FordPath';
            expect(storedGroupJsonl(device.server, old)).toBeNull();
            expect(storedGroupJsonl(device.server, id)).toEqual(original);
            expect(storedGroupDefinition(device.server, group)).toMatchObject({ id: group, chats: [id], chat_id: id });
            await assertRenameComplete(scope, device, id);
            await editMessageViaUI(page, 0, 'Edited greeting: 渡口 🌙.');
            await sendRenameCommand(page, '/send Keep the complete new-address reply.');
            await expect.poll(() => storedGroupJsonl(device.server, id).at(-1).mes).toBe('Keep the complete new-address reply.');
            const edited = await assertRenameComplete(scope, device, id);
            expect(edited.slice(1).map(m => m.mes)).toEqual(['Edited greeting: 渡口 🌙.', 'Keep the complete new-address reply.']);
            expect(edited[0].chat_metadata.integrity).not.toBe(original[0].chat_metadata.integrity);
            await openChatByName(page, id);
            expect(await assertRenameComplete(scope, device, id)).toEqual(edited);
            await sendRenameCommand(page, '/closechat');
            await expect(page.locator(`.recentChat.group[data-file="${id}"]`)).toHaveCount(1);
            await page.locator(`.recentChat.group[data-file="${id}"]`).click();
            await page.waitForFunction(targetId => window.Luker.getContext().getCurrentChatId() === targetId, id);
            expect(await assertRenameComplete(scope, device, id)).toEqual(edited);
            await device.server.restart();
            device.runtimes.push(device.server.execArgv);
            await reloadS3Page(page);
            await selectRenameGroup(page, group);
            expect(await assertRenameComplete(scope, device, id)).toEqual(edited);
        });
    });

    test('imported rename preserves unknown fields and propagates the complete new identity over real LAN sync', async ({ resources, browser }, info) => {
        await runRenameScenario(resources, browser, info, async scope => {
            const a = await scope.device('Desk');
            const b = await scope.device('Tablet');
            const group = await createRenameGroup(scope, a);
            const old = await importRenameChat(scope, a.page);
            const imported = storedGroupJsonl(a.server, old);
            expect(imported[0].unknown_header).toEqual(RENAME_HEADER.unknown_header);
            expect(imported.slice(1)).toEqual(RENAME_IMPORTED);
            await flushRenameBaseline(a.page);
            const original = await assertRenameComplete(scope, a, old);
            for (const device of [a, b]) {
                await openLanSyncPanel(device.page);
                await setSyncSchedule(device.page, { idleSeconds: 3600, pollSeconds: 3600 });
                await setSyncDeviceLabel(device.page, device.label);
            }
            const link = await generatePairingLink(a.page, { label: 'Tablet', categories: ['characters', 'chats'] });
            const since = Date.now();
            expect(await acceptPairingLink(b.page, link, { categories: ['characters', 'chats'], localLabel: 'Desk' })).toBe('success');
            await waitForBackendSync(a.page, { label: 'Tablet', since });
            await waitForBackendSync(b.page, { label: 'Desk', since });
            await closeAllPopups(a.page);
            await closeAnyOpenTopSettingsDrawer(a.page);
            await reloadS3Page(a.page);
            await selectRenameGroup(a.page, group);
            await openChatByName(a.page, old);
            await renameFromManager(scope, a, old, 'Imported Ford');
            expect(storedGroupJsonl(a.server, 'Imported Ford')).toEqual(original);
            await assertRenameComplete(scope, a, 'Imported Ford');
            await editMessageViaUI(a.page, 0, 'Edited imported greeting: 渡口 🌙.');
            await sendRenameCommand(a.page, '/send Imported follow-up at the new address.');
            await expect.poll(() => storedGroupJsonl(a.server, 'Imported Ford').at(-1).mes).toBe('Imported follow-up at the new address.');
            const after = await assertRenameComplete(scope, a, 'Imported Ford');
            expect(after[0].unknown_header).toEqual(RENAME_HEADER.unknown_header);
            expect(after[0].chat_metadata.unknown).toEqual(RENAME_HEADER.chat_metadata.unknown);
            expect(after[2]).toEqual(RENAME_IMPORTED[1]);
            await openLanSyncPanel(a.page);
            expect(await clickSyncNow(a.page, 'Tablet')).toBe('success');
            await expect.poll(() => storedGroupJsonl(b.server, 'Imported Ford'), { timeout: 60_000 }).toEqual(after);
            expect(storedGroupJsonl(b.server, old)).toBeNull();
            expect(storedGroupDefinition(b.server, group).chats).toContain('Imported Ford');
            expect(storedGroupDefinition(b.server, group).chats).not.toContain(old);
            await reloadS3Page(b.page);
            await selectRenameGroup(b.page, group);
            await openChatByName(b.page, 'Imported Ford');
            expect(await assertRenameComplete(scope, b, 'Imported Ford')).toEqual(after);
            await b.server.restart();
            b.runtimes.push(b.server.execArgv);
            await reloadS3Page(b.page);
            await selectRenameGroup(b.page, group);
            expect(await assertRenameComplete(scope, b, 'Imported Ford')).toEqual(after);
        });
    });

    test('genuine occupied destination retains both conversations and current group identity', async ({ resources, browser }, info) => {
        await runRenameScenario(resources, browser, info, async scope => {
            const device = await scope.device('Collision');
            const page = device.page;
            const group = await createRenameGroup(scope, device);
            const first = (await liveGroupState(page)).id;
            await renameFromManager(scope, device, first, 'Occupied Ford');
            const source = await importRenameChat(scope, page);
            await assertRenameComplete(scope, device, source);
            const beforeSource = storedGroupJsonl(device.server, source);
            const beforeTarget = storedGroupJsonl(device.server, 'Occupied Ford');
            const owner = storedGroupDefinition(device.server, group);
            const current = await liveGroupState(page);
            await renameFromManager(scope, device, source, 'Occupied Ford', { conflict: true });
            expect(storedGroupJsonl(device.server, source)).toEqual(beforeSource);
            expect(storedGroupJsonl(device.server, 'Occupied Ford')).toEqual(beforeTarget);
            const ownerAfter = storedGroupDefinition(device.server, group);
            expect(ownerAfter).toEqual({ ...owner, date_last_chat: expect.any(Number) });
            expect(ownerAfter.date_last_chat).toBeGreaterThanOrEqual(owner.date_last_chat);
            expect((await liveGroupState(page)).id).toBe(current.id);
            expect((await liveGroupState(page)).messages).toEqual(current.messages);
            await assertRenameComplete(scope, device, source);
        });
    });

    test('welcome pin follows sanitized inactive rename without changing owner current pointer and survives collision history recent and restart', async ({ resources, browser }, info) => {
        await runRenameScenario(resources, browser, info, async scope => {
            const device = await scope.device('Pinned');
            const page = device.page;
            const group = await createRenameGroup(scope, device);
            const source = (await liveGroupState(page)).id;
            const sourcePayload = await assertRenameComplete(scope, device, source);
            const current = await importRenameChat(scope, page);
            const currentPayload = await assertRenameComplete(scope, device, current);
            await sendRenameCommand(page, '/closechat');
            await expect(welcomeGroupRow(page, source)).toBeVisible();
            await welcomeGroupRow(page, source).locator('.pinChat').click();
            await expect(welcomeGroupRow(page, source).locator('.pinChat')).toHaveClass(/active/);
            const pinBefore = await livePinnedChats(page);
            const oldKey = `group_${group}_${source}.jsonl`;
            const newKey = `group_${group}_PinnedFord.jsonl`;
            expect(pinBefore[oldKey]).toMatchObject({ group, file_name: `${source}.jsonl` });
            await expect.poll(() => storedPinnedChats(device.server)).toEqual(pinBefore);
            const ownerBefore = storedGroupDefinition(device.server, group);
            expect(ownerBefore.chat_id).toBe(current);
            expect(ownerBefore.chats).toContain(source);
            scope.records.push({ label: 'welcome-pinned-before', pins: pinBefore, owner: ownerBefore, source: sourcePayload, current: currentPayload });

            await renameFromWelcome(scope, device, source, 'Pinned?Ford');
            const expectedPins = { ...pinBefore, [newKey]: { group, file_name: 'PinnedFord.jsonl' } };
            delete expectedPins[oldKey];
            const expectedOwner = { ...ownerBefore, chats: ownerBefore.chats.map(id => (id === source ? 'PinnedFord' : id)) };
            await expect.poll(async () => livePinnedChats(page)).toEqual(expectedPins);
            await expect.poll(() => storedPinnedChats(device.server)).toEqual(expectedPins);
            await expect(welcomeGroupRow(page, 'PinnedFord').locator('.pinChat')).toHaveClass(/active/);
            expect(storedGroupDefinition(device.server, group)).toEqual(expectedOwner);
            expect(storedGroupJsonl(device.server, source)).toBeNull();
            expect(storedGroupJsonl(device.server, 'PinnedFord')).toEqual(sourcePayload);
            expect(storedGroupJsonl(device.server, current)).toEqual(currentPayload);
            scope.records.push({
                label: 'welcome-pinned-renamed',
                pins: await livePinnedChats(page),
                storedPins: storedPinnedChats(device.server),
                owner: storedGroupDefinition(device.server, group),
                source: storedGroupJsonl(device.server, 'PinnedFord'),
                current: storedGroupJsonl(device.server, current),
            });

            await renameFromWelcome(scope, device, 'PinnedFord', current, { conflict: true });
            expect(await livePinnedChats(page)).toEqual(expectedPins);
            expect(storedPinnedChats(device.server)).toEqual(expectedPins);
            expect(storedGroupDefinition(device.server, group)).toEqual(expectedOwner);
            expect(storedGroupJsonl(device.server, 'PinnedFord')).toEqual(sourcePayload);
            expect(storedGroupJsonl(device.server, current)).toEqual(currentPayload);

            await device.server.restart();
            device.runtimes.push(device.server.execArgv);
            await reloadS3Page(page);
            await expect(welcomeGroupRow(page, 'PinnedFord').locator('.pinChat')).toHaveClass(/active/);
            expect(await livePinnedChats(page)).toEqual(expectedPins);
            expect(storedPinnedChats(device.server)).toEqual(expectedPins);
            expect(storedGroupDefinition(device.server, group)).toEqual(expectedOwner);
            await welcomeGroupRow(page, 'PinnedFord').click();
            await page.waitForFunction(() => window.Luker.getContext().getCurrentChatId() === 'PinnedFord');
            expect(await assertRenameComplete(scope, device, 'PinnedFord')).toEqual(sourcePayload);
            await openChatByName(page, current);
            expect(await assertRenameComplete(scope, device, current)).toEqual(currentPayload);
            await openChatByName(page, 'PinnedFord');
            expect(await assertRenameComplete(scope, device, 'PinnedFord')).toEqual(sourcePayload);
            await sendRenameCommand(page, '/closechat');
            await expect(welcomeGroupRow(page, 'PinnedFord').locator('.pinChat')).toHaveClass(/active/);
            scope.records.push({
                label: 'welcome-pinned-restarted',
                pins: await livePinnedChats(page),
                storedPins: storedPinnedChats(device.server),
                owner: storedGroupDefinition(device.server, group),
                source: storedGroupJsonl(device.server, 'PinnedFord'),
                current: storedGroupJsonl(device.server, current),
            });
        });
    });
});
