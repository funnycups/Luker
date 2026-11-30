import { describe, test, expect, jest, afterEach } from '@jest/globals';
import { getStringHash } from '../../public/scripts/lib/string-hash.js';
import {
    parseDecorators,
    prepareWorldInfoEntriesFromBook,
    cloneWorldInfoEntryForLoadEvent,
    finalizePreparedWorldInfoEntry,
} from '../../public/scripts/lib/world-info-entry-prep.js';

function legacyPrepare(rawEntriesObj, worldName) {
    return Object.keys(rawEntriesObj)
        .map((k) => rawEntriesObj[k])
        .map(({ uid, ...rest }) => ({ uid, world: worldName, ...rest }))
        .map((entry) => {
            const [decorators, content] = parseDecorators(entry.content || '');
            return { ...entry, decorators, content };
        })
        .map((entry) => {
            const hash = getStringHash(JSON.stringify(entry));
            return { ...entry, hash };
        });
}

describe('world-info-entry-prep', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('matches legacy decorators and JSON hash exactly across varied entry shapes', () => {
        const book = {
            entries: {
                0: {
                    uid: 0,
                    key: ['hero', 'academy'],
                    keysecondary: ['magic'],
                    content: '@@activate\n@@@dont_activate\nReal body text',
                    comment: 'With decorators',
                    characterFilter: { isExclude: false, names: ['charA'], tags: [] },
                    extensions: { depth: 4, nested: { a: [1, 2] } },
                },
                1: {
                    uid: 1,
                    key: ['plain'],
                    comment: 'Missing content field',
                },
                2: {
                    uid: 2,
                    key: ['fallback'],
                    content: '@@unknown_dec\n@@@dont_activate\nBody after fallback',
                },
            },
        };

        const expected = legacyPrepare(book.entries, 'TestBook');
        const actual = prepareWorldInfoEntriesFromBook(book, 'TestBook');

        expect(actual).toEqual(expected);
        expect(actual.map((e) => e.hash)).toEqual(expected.map((e) => e.hash));
    });

    test('caches decorator parsing and hash per raw entry object across repeated scans', () => {
        const book = {
            entries: {
                0: { uid: 0, key: ['k1'], content: 'Entry one' },
                1: { uid: 1, key: ['k2'], content: '@@activate\nEntry two' },
            },
        };

        const first = prepareWorldInfoEntriesFromBook(book, 'CachedBook');
        const stringifySpy = jest.spyOn(JSON, 'stringify');

        const second = prepareWorldInfoEntriesFromBook(book, 'CachedBook');
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(second).toEqual(first);
    });

    test('returned entries are isolated from cached raw book and from each other', () => {
        const book = {
            entries: {
                0: {
                    uid: 0,
                    key: ['alpha'],
                    keysecondary: ['beta'],
                    content: '@@activate\nOriginal content',
                    characterFilter: { isExclude: false, names: ['Alice'], tags: ['t1'] },
                    extensions: { nested: { count: 1 } },
                },
            },
        };

        const first = prepareWorldInfoEntriesFromBook(book, 'IsoBook');
        first[0].content = 'mutated';
        first[0].key.push('poison');
        first[0].decorators.push('@@dont_activate');
        first[0].characterFilter.names.push('Mallory');
        first[0].extensions.nested.count = 999;

        const second = prepareWorldInfoEntriesFromBook(book, 'IsoBook');
        expect(second[0].content).toBe('Original content');
        expect(second[0].key).toEqual(['alpha']);
        expect(second[0].decorators).toEqual(['@@activate']);
        expect(second[0].characterFilter.names).toEqual(['Alice']);
        expect(second[0].extensions.nested.count).toBe(1);
    });

    test('listener-mutated entry path produces accurate hash after WORLDINFO_ENTRIES_LOADED edits', () => {
        const rawEntry = { uid: 7, key: ['a'], content: 'Before listener' };
        const cloned = cloneWorldInfoEntryForLoadEvent(rawEntry, 'ListenerBook');
        cloned.content = '@@activate\nAfter listener';
        const finalized = finalizePreparedWorldInfoEntry(cloned);

        const [expected] = legacyPrepare({ 7: { uid: 7, key: ['a'], content: '@@activate\nAfter listener' } }, 'ListenerBook');
        expect(finalized).toEqual(expected);
        expect(rawEntry.content).toBe('Before listener');
    });
});
