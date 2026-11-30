import { describe, test, expect, jest } from '@jest/globals';
import { normalizeSearchText, paginateSelect2Options } from '../../public/scripts/lib/search-normalize.js';

await jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    fuzzySearchCharacters: () => [],
    fuzzySearchGroups: () => [],
    fuzzySearchPersonas: () => [],
    fuzzySearchTags: () => [],
    fuzzySearchWorldInfo: () => [],
    power_user: {},
}));
await jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    tag_map: {},
}));

const {
    keywordSearchWorldInfo,
    FilterHelper,
    FILTER_TYPES,
    WORLD_INFO_SEARCH_MODES,
} = await import('../../public/scripts/filters.js');

describe('search-normalize', () => {
    test('normalizeSearchText handles ASCII, CJK, accented Latin, and variation selectors identically to full NFD', () => {
        expect(normalizeSearchText('  Hello World  ')).toBe('hello world');
        expect(normalizeSearchText('炎孕学院DLC5')).toBe('炎孕学院dlc5');
        expect(normalizeSearchText('Café Naïve')).toBe('cafe naive');
        expect(normalizeSearchText('❤️World')).toBe('❤world');
        expect(normalizeSearchText('')).toBe('');
        expect(normalizeSearchText(null)).toBe('');
    });

    test('paginateSelect2Options filters case/accent-insensitively and paginates with accurate more flag', () => {
        const items = Array.from({ length: 120 }, (_, i) => ({
            id: String(i),
            text: i === 5 ? 'Café Special' : `Keyword_${String(i).padStart(3, '0')}`,
        }));

        const p1 = paginateSelect2Options(items, { page: 1, pageSize: 50 });
        expect(p1.results).toHaveLength(50);
        expect(p1.pagination).toEqual({ more: true });

        const p3 = paginateSelect2Options(items, { page: 3, pageSize: 50 });
        expect(p3.results).toHaveLength(20);
        expect(p3.pagination).toEqual({ more: false });

        const filtered = paginateSelect2Options(items, { query: 'cafe', page: 1, pageSize: 50 });
        expect(filtered.results).toEqual([{ id: '5', text: 'Café Special' }]);
        expect(filtered.pagination).toEqual({ more: false });
    });
});

describe('keywordSearchWorldInfo and FilterHelper.wiSearchFilter', () => {
    const entries = [
        { uid: 0, comment: 'Café', key: ['coffee'], content: 'Warm espresso', group: 'shops', position: 0 },
        { uid: 1, comment: 'Academy Rules', key: ['炎孕学院'], content: 'Students follow guild rules', group: 'lore', position: 4, role: 0 },
        { uid: 2, comment: 'Magic Shop', key: ['potion'], content: 'Sells Café beans and mana', group: 'shops', automationId: 'auto-99', position: 4, role: 2 },
    ];

    test('scores exact title < title include < group < content and respects scopes and negation', () => {
        const results = keywordSearchWorldInfo(entries, 'cafe');
        expect(results).toEqual([
            { item: entries[0], score: 0 },
            { item: entries[2], score: 5 },
        ]);

        const titleOnly = keywordSearchWorldInfo(entries, 'title:cafe', { advancedSyntax: true });
        expect(titleOnly.map(r => r.item.uid)).toEqual([0]);

        const negated = keywordSearchWorldInfo(entries, 'group:shops -magic', { advancedSyntax: true });
        expect(negated.map(r => r.item.uid)).toEqual([0]);

        const roleMatch = keywordSearchWorldInfo(entries, 'role:assistant', { advancedSyntax: true });
        expect(roleMatch.map(r => r.item.uid)).toEqual([2]);

        const orMatch = keywordSearchWorldInfo(entries, 'uid:1 OR autoid:auto-99', { advancedSyntax: true });
        expect(orMatch.map(r => r.item.uid)).toEqual([1, 2]);
    });

    test('FilterHelper.wiSearchFilter preserves order and populates scoreCache cleanly', () => {
        const helper = new FilterHelper(() => {});
        helper.filterData[FILTER_TYPES.WORLD_INFO_SEARCH] = 'cafe';
        helper.filterData[FILTER_TYPES.WORLD_INFO_SEARCH_MODE] = WORLD_INFO_SEARCH_MODES.KEYWORD;

        const filtered = helper.wiSearchFilter(entries);
        expect(filtered).toEqual([entries[0], entries[2]]);
        expect(helper.getScore(FILTER_TYPES.WORLD_INFO_SEARCH, 0)).toBe(0);
        expect(helper.getScore(FILTER_TYPES.WORLD_INFO_SEARCH, 2)).toBe(5);
    });
});
