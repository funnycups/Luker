import { describe, test, expect } from '@jest/globals';
import path from 'node:path';
import { SYNC_CATEGORIES, getCategoryById, resolveCategoryPaths } from '../../src/sync/categories.js';

describe('SYNC_CATEGORIES registry', () => {
    test('is a non-empty array of distinct ids', () => {
        expect(Array.isArray(SYNC_CATEGORIES)).toBe(true);
        expect(SYNC_CATEGORIES.length).toBeGreaterThan(5);
        const ids = SYNC_CATEGORIES.map(c => c.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    test('every entry has the required shape', () => {
        for (const cat of SYNC_CATEGORIES) {
            expect(typeof cat.id).toBe('string');
            expect(typeof cat.displayKey).toBe('string');
            expect(typeof cat.descriptionKey).toBe('string');
            expect(Array.isArray(cat.paths)).toBe(true);
            expect(cat.paths.length).toBeGreaterThan(0);
            expect(['file', 'none']).toContain(cat.conflictMode);
            expect(['on', 'opt-in', 'never']).toContain(cat.syncDefault);
            expect(Array.isArray(cat.warnings)).toBe(true);
        }
    });

    test('getCategoryById finds a known category and returns null for unknown', () => {
        expect(getCategoryById('characters')).toBeTruthy();
        expect(getCategoryById('characters').id).toBe('characters');
        expect(getCategoryById('does-not-exist')).toBeNull();
    });

    test('resolveCategoryPaths returns absolute paths that stay within the user root', () => {
        const fakeDirs = {
            root: '/tmp/fake-user',
            characters: '/tmp/fake-user/characters',
            chats: '/tmp/fake-user/chats',
            groups: '/tmp/fake-user/groups',
            groupChats: '/tmp/fake-user/group chats',
            worlds: '/tmp/fake-user/worlds',
            cardApps: '/tmp/fake-user/card-apps',
            openAI_Settings: '/tmp/fake-user/OpenAI Settings',
            novelAI_Settings: '/tmp/fake-user/NovelAI Settings',
            koboldAI_Settings: '/tmp/fake-user/KoboldAI Settings',
            textGen_Settings: '/tmp/fake-user/TextGen Settings',
            instruct: '/tmp/fake-user/instruct',
            context: '/tmp/fake-user/context',
            sysprompt: '/tmp/fake-user/sysprompt',
            reasoning: '/tmp/fake-user/reasoning',
            themes: '/tmp/fake-user/themes',
            movingUI: '/tmp/fake-user/movingUI',
            quickreplies: '/tmp/fake-user/QuickReplies',
            assets: '/tmp/fake-user/assets',
            backgrounds: '/tmp/fake-user/backgrounds',
            avatars: '/tmp/fake-user/User Avatars',
            files: '/tmp/fake-user/user/files',
            fonts: '/tmp/fake-user/user/fonts',
            userImages: '/tmp/fake-user/user/images',
            comfyWorkflows: '/tmp/fake-user/user/workflows',
            vectors: '/tmp/fake-user/vectors',
            extensions: '/tmp/fake-user/extensions',
            states: '/tmp/fake-user/states',
        };
        const chats = getCategoryById('chats');
        for (const p of resolveCategoryPaths(chats, fakeDirs)) {
            expect(p.absolutePath.startsWith(fakeDirs.root + path.sep)).toBe(true);
        }

        for (const cat of SYNC_CATEGORIES) {
            for (const p of resolveCategoryPaths(cat, fakeDirs)) {
                expect(typeof p.absolutePath).toBe('string');
                expect(['file', 'directory']).toContain(p.kind);
                const startsAtRoot = p.absolutePath === fakeDirs.root
                    || p.absolutePath.startsWith(fakeDirs.root + path.sep);
                expect(startsAtRoot).toBe(true);
            }
        }
    });

    test('resolveCategoryPaths throws when a resolver returns a non-string', () => {
        const fakeDirs = { root: '/tmp/fake-user', chats: '/tmp/fake-user/chats' };
        const bogus = {
            id: 'bogus',
            displayKey: 'sync.category.bogus',
            descriptionKey: 'sync.category.bogus.desc',
            paths: [{ kind: 'directory', from: directories => directories.chatz }],
            conflictMode: 'file',
            syncDefault: 'on',
            warnings: [],
        };
        expect(() => resolveCategoryPaths(bogus, fakeDirs)).toThrow();
    });
});
