// Endpoint parity for stats.recreateStats: it must drive aggregates from
// ChatRepo so a db-mode user's stats survive boot-time refresh + /recreate.

import fs from 'node:fs';
import path from 'node:path';

import { testWithResources } from '../../harness/jest.js';
import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { recreateStats } from '../../../src/endpoints/stats.js';
import { getChatRepo, getStatsRepo } from '../../../src/storage/index.js';

const HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };

describe.each(ENDPOINT_HARNESSES)('stats.recreateStats on $name', ({ mode }) => {
    testWithResources('REGRESSION: recreateStats walks Repo chats and produces non-empty per-character stats', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode, mount: () => {} });
        // Plant a fake character PNG (recreateStats walks character dir for
        // .png names and uses each name as a key).
        fs.mkdirSync(harness.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'stub');

        // Save two chats via the Repo so they're visible in every storage mode.
        await getChatRepo().save(harness.handle, 'Alice', 'c1', HEADER, [
            { name: 'User', is_user: true, mes: 'hi there' },
            { name: 'Alice', is_user: false, mes: 'hello again' },
        ], null);
        await getChatRepo().save(harness.handle, 'Alice', 'c2', HEADER, [
            { name: 'User', is_user: true, mes: 'another one' },
        ], null);

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);

        const stats = await getStatsRepo().get(harness.handle);
        expect(stats).toBeTruthy();
        // The per-character key is sanitize('Alice') === 'Alice'.
        const ent = stats['Alice'];
        expect(ent).toBeDefined();
        expect(ent.user_msg_count).toBe(2); // c1 has 1 user msg + c2 has 1
        expect(ent.non_user_msg_count).toBe(1);
        expect(ent.user_word_count).toBeGreaterThan(0);
        expect(ent.date_last_chat).toBeGreaterThan(0);
    });

    testWithResources('switching the displayed reply leaves rebuilt word and time totals unchanged', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode, mount: () => {} });
        fs.mkdirSync(h.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(h.dirs.characters, 'Alice.png'), 'stub');
        const swipes = ['Hello', 'What is new?', 'All good'];
        const swipe_info = [1, 4, 2].map(seconds => ({
            gen_started: '2026-01-01T00:00:00Z',
            gen_finished: `2026-01-01T00:00:0${seconds}Z`,
        }));

        for (const swipe_id of [0, 1, 2]) {
            await getChatRepo().save(h.handle, 'Alice', 'chat', HEADER, [{
                name: 'Alice', is_user: false, mes: swipes[swipe_id], swipes, swipe_id, swipe_info, ...swipe_info[swipe_id],
            }], null);
            await recreateStats(h.handle, h.dirs.chats, h.dirs.characters);
            expect((await getStatsRepo().get(h.handle)).Alice).toMatchObject({
                non_user_word_count: 6, non_user_msg_count: 3, total_swipe_count: 2, total_gen_time: 7000,
            });
        }
    });

    testWithResources('legacy replies without swipe_info estimate time only for additional swipes', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode, mount: () => {} });
        fs.mkdirSync(h.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(h.dirs.characters, 'Alice.png'), 'stub');
        await getChatRepo().save(h.handle, 'Alice', 'legacy', HEADER, [{
            name: 'Alice', is_user: false, mes: 'Hello', swipes: ['Hello', 'All good'],
            gen_started: '2026-01-01T00:00:00Z', gen_finished: '2026-01-01T00:00:01Z',
        }], null);

        await recreateStats(h.handle, h.dirs.chats, h.dirs.characters);

        expect((await getStatsRepo().get(h.handle)).Alice).toMatchObject({
            non_user_word_count: 3, non_user_msg_count: 2, total_swipe_count: 1, total_gen_time: 2000,
        });
    });

    testWithResources('a missing alternate text does not discard its timing or the selected reply', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode, mount: () => {} });
        fs.mkdirSync(h.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(h.dirs.characters, 'Alice.png'), 'stub');
        const gen_started = '2026-01-01T00:00:00Z';
        await getChatRepo().save(h.handle, 'Alice', 'partial', HEADER, [{
            name: 'Alice', is_user: false, mes: 'All good', swipes: [null, 'All good'], swipe_id: 1,
            gen_started, gen_finished: '2026-01-01T00:00:02Z',
            swipe_info: [{ gen_started, gen_finished: '2026-01-01T00:00:01Z' }],
        }], null);

        await recreateStats(h.handle, h.dirs.chats, h.dirs.characters);

        expect((await getStatsRepo().get(h.handle)).Alice).toMatchObject({
            non_user_word_count: 2, non_user_msg_count: 1, total_gen_time: 3000,
        });
    });

    testWithResources('REGRESSION: recreateStats survives engine restart (data fully in Repo, not on disk)', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode, mount: () => {} });
        fs.mkdirSync(harness.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.characters, 'Alice.png'), 'stub');
        await getChatRepo().save(harness.handle, 'Alice', 'm', HEADER, [
            { name: 'User', is_user: true, mes: 'hi' },
        ], null);

        await harness.reopenEngine();

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);
        const stats = await getStatsRepo().get(harness.handle);
        expect(stats['Alice'].user_msg_count).toBe(1);
    });

    testWithResources('recreateStats collects stats for uppercase .PNG character cards', async (scope) => {
        const harness = await makeEndpointHarness({ scope, mode, mount: () => {} });
        fs.mkdirSync(harness.dirs.characters, { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.characters, 'Alice.PNG'), 'stub');
        await getChatRepo().save(harness.handle, 'Alice', 'upper-chat', HEADER, [
            { name: 'User', is_user: true, mes: 'hello uppercase' },
            { name: 'Alice', is_user: false, mes: 'reply uppercase' },
        ], null);

        await recreateStats(harness.handle, harness.dirs.chats, harness.dirs.characters);
        const stats = await getStatsRepo().get(harness.handle);
        expect(stats['Alice']).toBeDefined();
        expect(stats['Alice'].user_msg_count).toBe(1);
        expect(stats['Alice'].non_user_msg_count).toBe(1);
    });
});
