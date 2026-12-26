import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    reloadAndAwait,
    deleteMessageViaUI,
} from '../_lib/page.js';
import { openVarOpsPanel, getRenderedVarOpsRows } from '../_lib/ui-mg-varops.js';

async function bootVarOpsScenario(scope, scenarioId, scriptedReplies) {
    const mock = await startMockLLM({ scriptedReplies });
    const server = await startServer({ scope, batchKey: 'varops', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function openSeraphinaChat(page, baseURL) {
    await awaitMainUI(page, baseURL);
    await selectCharacterByName(page, 'Seraphina');
    await page.waitForFunction(() => {
        const ctx = window.Luker.getContext();
        return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
    }, { timeout: 10_000 }).catch(() => {});
}

async function sendSlashCommand(page, command) {
    const textarea = page.locator('#send_textarea');
    await textarea.fill(command);
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
    await page.locator('#send_but').click();
    await page.waitForFunction(() => {
        const ta = document.querySelector('#send_textarea');
        return ta && ta.value === '';
    }, { timeout: 15_000 });
}

test.describe('varops: panel, floor-state inspector, rollback, and persistence', () => {
    test('multiple var-ops per turn render as rows in the flask panel and survive server restart', async ({ resources, page }) => {
        const richReply = [
            '*Seraphina drops to one knee at the lantern base, salt cracking on her cuffs.* ',
            'The wick is fickle tonight. {{setvar::hp::50}}{{setvar::tension::high}}',
            ' She wedges the spyglass under one arm. {{incvar::hp}}',
            ' "Take the lantern," she says, pressing it into your palm. {{pushvar::inventory::lantern}}',
            ' "And keep your eyes on the third breaker — that one has been lying to me all watch."',
        ].join('');
        const restartReply = '*Seraphina nods.* "The tally still reads as it did at the third bell."';

        const { server, mock } = await bootVarOpsScenario(resources, 'multi-ops-per-turn', [richReply, restartReply]);
        try {
            await openSeraphinaChat(page, server.baseURL);

            const { replyId } = await sendMessageAndAwaitReply(
                page,
                'I will hold the lantern. Tell me what the breaker is doing.',
            );

            await page.waitForFunction((id) => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat?.[id];
                if (!m || !Array.isArray(m?.extra?.var_ops) || m.extra.var_ops.length === 0) return false;
                return !String(m.mes || '').includes('{{setvar');
            }, replyId, { timeout: 20_000 });

            const persisted = await page.evaluate((id) => {
                const ctx = window.Luker.getContext();
                const m = ctx.chat?.[id];
                return { mes: m?.mes || '', ops: m?.extra?.var_ops || [] };
            }, replyId);

            expect(persisted.mes).not.toContain('{{setvar');
            expect(persisted.mes).not.toContain('{{incvar');
            expect(persisted.mes).not.toContain('{{pushvar');
            expect(persisted.mes).toContain('third breaker');
            expect(persisted.ops).toEqual([
                { op: 'setvar', key: 'hp', value: '50' },
                { op: 'setvar', key: 'tension', value: 'high' },
                { op: 'incvar', key: 'hp' },
                { op: 'pushvar', key: 'inventory', value: 'lantern' },
            ]);

            await openVarOpsPanel(page, replyId);
            const rows = await getRenderedVarOpsRows(page);
            expect(rows).toEqual([
                { op: 'setvar', key: 'hp', value: '50', path: '' },
                { op: 'setvar', key: 'tension', value: 'high', path: '' },
                { op: 'incvar', key: 'hp', value: '', path: '' },
                { op: 'pushvar', key: 'inventory', value: 'lantern', path: '' },
            ]);

            await page.locator('.popup-button-cancel').first().click().catch(() => {});
            await page.waitForTimeout(1200);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length >= 2;
            }, { timeout: 15_000 });

            const reopenId = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                for (let i = ctx.chat.length - 1; i >= 0; i--) {
                    if (!ctx.chat[i]?.is_user && Array.isArray(ctx.chat[i]?.extra?.var_ops) && ctx.chat[i].extra.var_ops.length > 0) {
                        return i;
                    }
                }
                return -1;
            });
            expect(reopenId, 'expected an assistant message with var_ops after reload').toBeGreaterThanOrEqual(0);

            await openVarOpsPanel(page, reopenId);
            const reopenedRows = await getRenderedVarOpsRows(page);
            expect(reopenedRows).toEqual([
                { op: 'setvar', key: 'hp', value: '50', path: '' },
                { op: 'setvar', key: 'tension', value: 'high', path: '' },
                { op: 'incvar', key: 'hp', value: '', path: '' },
                { op: 'pushvar', key: 'inventory', value: 'lantern', path: '' },
            ]);
            await page.locator('.popup-button-cancel').first().click().catch(() => {});
        } finally {
            await mock.stop();
        }
    });

    test('per-message flask icon is un-hidden by handler and panel mirrors recorded ops and full state', async ({ resources, page }) => {
        const replies = [
            '*Seraphina lights the lantern with the patience of long habit.* {{setvar::hp::50}} *The wick takes; she nods once.* {{setvar::tension::low}}',
            '*She glances toward the dark beyond the lantern\'s glow.* {{incvar::hp}}{{setvar::weather::clear}} "The sea is steady tonight."',
            '*A gull cries over the breaker; she does not flinch.* {{pushvar::inventory::lantern}}{{pushvar::inventory::spyglass}} "Hold these — both at once if it comes to that."',
        ];

        const { server, mock } = await bootVarOpsScenario(resources, 'inspector-ui', replies);
        try {
            await openSeraphinaChat(page, server.baseURL);

            const replyIds = [];
            for (const text of [
                'Light the lantern — I need to see the breakers.',
                'The wind is still; what does the sea look like to you?',
                'Hand me what I need before the tide turns.',
            ]) {
                const { replyId } = await sendMessageAndAwaitReply(page, text);
                await page.waitForFunction((id) => {
                    const ctx = window.Luker.getContext();
                    const m = ctx.chat?.[id];
                    return Boolean(m && Array.isArray(m?.extra?.var_ops) && m.extra.var_ops.length > 0);
                }, replyId, { timeout: 15_000 });
                replyIds.push(replyId);
            }

            await page.waitForFunction((idxs) => idxs.every((idx) => {
                const el = document.querySelector(`.mes[mesid="${idx}"] .mes_var_ops`);
                return el && el.style.display !== 'none';
            }), replyIds, { timeout: 15_000 });
            const buttonStyles = await page.evaluate((idxs) => {
                return idxs.map((idx) => {
                    const el = document.querySelector(`.mes[mesid="${idx}"] .mes_var_ops`);
                    return { idx, exists: !!el, inlineDisplay: el?.style.display ?? null };
                });
            }, replyIds);
            for (const b of buttonStyles) {
                expect(b.exists, `flask icon DOM exists for floor ${b.idx}`).toBe(true);
                expect(
                    b.inlineDisplay,
                    `flask icon inline display flipped off "none" for floor ${b.idx} (saw="${b.inlineDisplay}")`,
                ).not.toBe('none');
            }

            const latestId = replyIds[replyIds.length - 1];
            await openVarOpsPanel(page, latestId);
            const rows = await getRenderedVarOpsRows(page);
            expect(rows).toEqual([
                { op: 'pushvar', key: 'inventory', value: 'lantern', path: '' },
                { op: 'pushvar', key: 'inventory', value: 'spyglass', path: '' },
            ]);
            await page.locator('.popup-button-cancel').first().click().catch(() => {});

            const fullState = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chatMetadata?.variables ?? null;
            });
            expect(Number(fullState.hp)).toBe(51);
            expect(fullState.tension).toBe('low');
            expect(fullState.weather).toBe('clear');
            expect(JSON.parse(fullState.inventory)).toEqual(['lantern', 'spyglass']);
        } finally {
            await mock.stop();
        }
    });

    test('deleting assistant turns rolls back variable state and persists across restart', async ({ resources, page }) => {
        test.setTimeout(240_000);
        const reply = (n) => [
            `*Seraphina marks the slate with a steady hand.* {{setvar::count::${n}}}`,
            ` "Mark ${n} on the tally, keep — that brings us to ${n}."`,
        ].join('');

        const { server, mock } = await bootVarOpsScenario(resources, 'rollback-turn', [reply(1), reply(2), reply(3)]);
        try {
            await openSeraphinaChat(page, server.baseURL);

            const replyIds = [];
            for (const text of [
                'Tally one for the first watch.',
                'Tally two when the wind shifts.',
                'Tally three at the third bell.',
            ]) {
                const { replyId } = await sendMessageAndAwaitReply(page, text);
                await page.waitForFunction((id) => {
                    const ctx = window.Luker.getContext();
                    const m = ctx.chat?.[id];
                    return Boolean(m && Array.isArray(m?.extra?.var_ops) && m.extra.var_ops.length > 0);
                }, replyId, { timeout: 15_000 });
                replyIds.push(replyId);
            }

            const initial = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    count: ctx.chatMetadata?.variables?.count ?? null,
                    chatLen: ctx.chat.length,
                };
            });
            expect(Number(initial.count), 'count is 3 after three turns').toBe(3);

            await deleteMessageViaUI(page, replyIds[2]);
            await page.waitForFunction((prev) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.length === prev - 1
                    && Number(ctx.chatMetadata?.variables?.count) === 2;
            }, initial.chatLen, { timeout: 15_000 });

            const after1 = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    count: ctx.chatMetadata?.variables?.count ?? null,
                    chatLen: ctx.chat.length,
                };
            });
            expect(after1.chatLen, 'delete removed one message').toBe(initial.chatLen - 1);
            expect(Number(after1.count), 'rebuild yields the previous turn value').toBe(2);

            await openVarOpsPanel(page, replyIds[1]);
            const turn2Rows = await getRenderedVarOpsRows(page);
            expect(turn2Rows).toEqual([
                { op: 'setvar', key: 'count', value: '2', path: '' },
            ]);
            await page.locator('.popup:visible .popup-button-cancel').last().click().catch(() => {});
            await page.locator('.var-ops-panel').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

            const viaContextApi = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return String(ctx.variables.local.get('count'));
            });
            expect(Number(viaContextApi)).toBe(2);

            await deleteMessageViaUI(page, after1.chatLen - 1);
            await page.waitForFunction((prev) => {
                const ctx = window.Luker.getContext();
                return ctx.chat.length === prev - 1;
            }, after1.chatLen, { timeout: 15_000 });

            const after1Chat = await page.evaluate(() => window.Luker.getContext().chat.length);
            await deleteMessageViaUI(page, after1Chat - 1);
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Number(ctx.chatMetadata?.variables?.count) === 1;
            }, null, { timeout: 15_000 });

            const after2 = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    count: ctx.chatMetadata?.variables?.count ?? null,
                    chatLen: ctx.chat.length,
                };
            });
            expect(Number(after2.count), 'further rollback to first turn yields count=1').toBe(1);

            await page.waitForTimeout(1200);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length > 0;
            }, { timeout: 15_000 });

            const afterRestart = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chatMetadata?.variables?.count ?? null;
            });
            expect(Number(afterRestart), 'count survives restart at rolled-back value').toBe(1);
        } finally {
            await mock.stop();
        }
    });

    test('/setvar typed into the textarea survives server restart and subsequent rebuilds', async ({ resources, page }) => {
        const { server, mock } = await bootVarOpsScenario(resources, 'setvar-persist', [
            '*Seraphina sets her elbow on the chart, watching you mark the slate.* "The wind tells me you have the tallies right."',
            '*Seraphina glances at the slate again.* "Still three. The numbers stand."',
        ]);
        try {
            await openSeraphinaChat(page, server.baseURL);

            await sendMessageAndAwaitReply(page, 'Mark the slate — I have three tallies for you tonight.');

            await sendSlashCommand(page, '/setvar key=watch_count 3');
            await sendSlashCommand(page, '/setvar key=keeper_name Briallen');
            await sendSlashCommand(page, '/setvar key=lantern_oil whale-oil');

            await page.waitForTimeout(1200);

            const beforeRestart = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    metadata: ctx.chatMetadata?.variables ?? null,
                    viaApi: {
                        watch_count: String(ctx.variables.local.get('watch_count')),
                        keeper_name: String(ctx.variables.local.get('keeper_name')),
                        lantern_oil: String(ctx.variables.local.get('lantern_oil')),
                    },
                };
            });
            expect(beforeRestart.metadata).toMatchObject({
                watch_count: '3',
                keeper_name: 'Briallen',
                lantern_oil: 'whale-oil',
            });
            expect(beforeRestart.viaApi.watch_count).toBe('3');
            expect(beforeRestart.viaApi.keeper_name).toBe('Briallen');
            expect(beforeRestart.viaApi.lantern_oil).toBe('whale-oil');

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, '');
            });
            const chatDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            expect(existsSync(chatDir), `chat dir exists at ${chatDir}`).toBe(true);
            const files = readdirSync(chatDir).filter(f => f.endsWith('.jsonl'));
            expect(files.length, 'at least one jsonl chat persisted').toBeGreaterThan(0);
            const chatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
            const targetFile = chatId && files.includes(`${chatId}.jsonl`) ? `${chatId}.jsonl` : files[0];
            const headerOnDisk = JSON.parse(readFileSync(resolve(chatDir, targetFile), 'utf8').split('\n')[0]);
            const persistedVars = headerOnDisk?.chat_metadata?.variables ?? {};
            expect(persistedVars).toMatchObject({
                watch_count: '3',
                keeper_name: 'Briallen',
                lantern_oil: 'whale-oil',
            });

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length > 0;
            }, { timeout: 15_000 });

            const afterRestart = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return {
                    metadata: ctx.chatMetadata?.variables ?? null,
                    viaApi: {
                        watch_count: String(ctx.variables.local.get('watch_count')),
                        keeper_name: String(ctx.variables.local.get('keeper_name')),
                        lantern_oil: String(ctx.variables.local.get('lantern_oil')),
                    },
                };
            });
            expect(afterRestart.metadata, 'cache hydrated from disk after restart').toMatchObject({
                watch_count: '3',
                keeper_name: 'Briallen',
                lantern_oil: 'whale-oil',
            });
            expect(afterRestart.viaApi.watch_count).toBe('3');
            expect(afterRestart.viaApi.keeper_name).toBe('Briallen');
            expect(afterRestart.viaApi.lantern_oil).toBe('whale-oil');

            await sendMessageAndAwaitReply(page, 'And the tally still stands at three. Confirm.');

            const afterNextTurn = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chatMetadata?.variables ?? null;
            });
            expect(afterNextTurn, 'slash-set keys survive the post-turn rebuild').toMatchObject({
                watch_count: '3',
                keeper_name: 'Briallen',
                lantern_oil: 'whale-oil',
            });
        } finally {
            await mock.stop();
        }
    });

    test('structured nested roster mutations render per turn, roll back on delete, and survive restart', async ({ resources, page }) => {
        const replies = [
            '*Seraphina gestures at the tally slate.* "Alice joined the watch at the second bell." {{setvar::roster.alice.hp::50}}',
            '*A scrape on the floor; Alice straightens.* "Took the sword from the rack." {{pushvar::roster.alice.inv::sword}}',
            '*The leather strap creaks.* "And the shield from the lower hook." {{pushvar::roster.alice.inv::shield}}',
            '*A clatter; Alice grimaces.* "Dropped the shield. The strap broke clean." {{popvar::roster.alice.inv}}',
            '*Footsteps on the stair.* "Bob came up with the second lantern." {{setvar::roster.bob.hp::30}}',
            '*A wince, a hand to the ribs.* "Alice took a knock at the third breaker — forty by the slate now." {{setvar::roster.alice.hp::40}}',
        ];
        const turnPrompts = [
            'Mark Alice on the roster — the second bell just rang.',
            'She is taking the sword?',
            'And the shield as well?',
            'What happened to the shield?',
            'Has Bob come up yet?',
            'How is Alice after the breaker?',
        ];
        const expectedOps = [
            { op: 'setvar', key: 'roster', value: '50', path: 'alice.hp' },
            { op: 'pushvar', key: 'roster', value: 'sword', path: 'alice.inv' },
            { op: 'pushvar', key: 'roster', value: 'shield', path: 'alice.inv' },
            { op: 'popvar', key: 'roster', value: '', path: 'alice.inv' },
            { op: 'setvar', key: 'roster', value: '30', path: 'bob.hp' },
            { op: 'setvar', key: 'roster', value: '40', path: 'alice.hp' },
        ];

        const { server, mock } = await bootVarOpsScenario(resources, 'roster-replay', [...replies]);
        try {
            await openSeraphinaChat(page, server.baseURL);

            const replyIds = [];
            for (let i = 0; i < turnPrompts.length; i++) {
                const { replyId } = await sendMessageAndAwaitReply(page, turnPrompts[i]);
                await page.waitForFunction((id) => {
                    const ctx = window.Luker.getContext();
                    const m = ctx.chat?.[id];
                    return Boolean(m && Array.isArray(m?.extra?.var_ops) && m.extra.var_ops.length > 0);
                }, replyId, { timeout: 15_000 });
                replyIds.push(replyId);

                await openVarOpsPanel(page, replyId);
                const rows = await getRenderedVarOpsRows(page);
                expect(rows, `turn ${i + 1} panel shows one row`).toHaveLength(1);
                expect(rows[0]).toEqual(expectedOps[i]);
                await page.locator('.popup:visible .popup-button-cancel').last().click().catch(() => {});
                await page.locator('.var-ops-panel').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
            }

            const afterAll = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return ctx.chatMetadata?.variables?.roster ?? null;
            });
            expect(afterAll, 'roster persisted as JSON string').toBeTruthy();
            expect(JSON.parse(afterAll)).toEqual({
                alice: { hp: 40, inv: ['sword'] },
                bob: { hp: 30 },
            });

            const lastReplyId = replyIds[replyIds.length - 1];
            await deleteMessageViaUI(page, lastReplyId);
            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                const roster = ctx.chatMetadata?.variables?.roster;
                if (!roster) return false;
                try {
                    const parsed = JSON.parse(roster);
                    return parsed?.alice?.hp === 50;
                } catch { return false; }
            }, null, { timeout: 15_000 });

            const afterCut = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return JSON.parse(ctx.chatMetadata?.variables?.roster ?? 'null');
            });
            expect(afterCut).toEqual({
                alice: { hp: 50, inv: ['sword'] },
                bob: { hp: 30 },
            });

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length > 0;
            }, { timeout: 15_000 });

            const afterRestart = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return JSON.parse(ctx.chatMetadata?.variables?.roster ?? 'null');
            });
            expect(afterRestart).toEqual({
                alice: { hp: 50, inv: ['sword'] },
                bob: { hp: 30 },
            });
        } finally {
            await mock.stop();
        }
    });
});
