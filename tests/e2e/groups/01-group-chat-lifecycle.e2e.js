import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, createNewChatViaUI } from '../_lib/page.js';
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

test.describe('group chat lifecycle: rotation, membership, director, and merge', () => {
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
});
