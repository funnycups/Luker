import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

test.beforeEach(testSetup.awaitST);

test.describe('entries in several inclusion groups', () => {
    /**
     * Scans with only the given entries loaded.
     * @param {import('@playwright/test').Page} page
     * @param {object[]} entries
     * @returns {Promise<string[]>} Names of the activated entries
     */
    async function scan(page, entries) {
        return page.evaluate(async (entries) => {
            const { eventSource, event_types } = await import('./scripts/events.js');
            const { checkWorldInfo, world_info_position } = await import('./scripts/world-info.js');
            const recursive = document.querySelector('#world_info_recursive');
            const wasRecursive = recursive.checked;
            $(recursive).prop('checked', true).trigger('input');
            try {
                eventSource.once(event_types.WORLDINFO_ENTRIES_LOADED, ({ globalLore }) => {
                    globalLore.push(...entries.map((entry, uid) => ({
                        world: 'Groups', uid, key: [], order: 100 - uid, position: world_info_position.before, ...entry,
                    })));
                });
                const { allActivatedEntries } = await checkWorldInfo([], 4096, true);
                return Array.from(allActivatedEntries, entry => entry.comment).sort();
            } finally {
                $(recursive).prop('checked', wasRecursive).trigger('input');
            }
        }, entries);
    }

    test('a loser of two groups does not displace an ungrouped entry', async ({ page }) => {
        expect(await scan(page, [
            { comment: 'both', constant: true, content: 'Both.', group: 'weather, place' },
            { comment: 'weather', constant: true, content: 'Weather.', group: 'weather', groupOverride: true },
            { comment: 'place', constant: true, content: 'Place.', group: 'place', groupOverride: true },
            { comment: 'ungrouped', constant: true, content: 'Ungrouped.' },
        ])).toEqual(['place', 'ungrouped', 'weather']);
    });

    for (const group of ['weather, place', 'weather, place, place']) {
        test(`an entry eliminated from one group cannot win another (${group})`, async ({ page }) => {
            expect(await scan(page, [
                { comment: 'both', constant: true, content: 'Both.', group, groupWeight: 1e9 },
                { comment: 'weather', constant: true, content: 'Weather.', group: 'weather', groupOverride: true },
                { comment: 'place', constant: true, content: 'Place.', group: 'place', groupWeight: 1 },
            ])).toEqual(['place', 'weather']);
        });
    }

    test('a group stays taken by an entry that activated earlier', async ({ page }) => {
        expect(await scan(page, [
            { comment: 'first', constant: true, content: 'It mentions thunder.', group: 'weather, place' },
            { comment: 'recursed', key: ['thunder'], content: 'Recursed.', group: 'weather' },
        ])).toEqual(['first']);
    });

    for (const group of ['weather, place', 'place, weather']) {
        test(`an entry of a taken group does not displace entries of another group (${group})`, async ({ page }) => {
            expect(await scan(page, [
                { comment: 'first', constant: true, content: 'It mentions thunder.', group: 'weather' },
                { comment: 'both', key: ['thunder'], content: 'Both.', group, groupWeight: 1e9 },
                { comment: 'place', key: ['thunder'], content: 'Place.', group: 'place', groupWeight: 1 },
            ])).toEqual(['first', 'place']);
        });
    }
});
