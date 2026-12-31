import { describe, test, expect } from '@jest/globals';
import {
    UNSET_SENTINEL,
    toStoredV2Character,
    getStoredCharaCardV2,
    getCharaCardV2,
    convertToV2,
    normalizeCharacterCardForStorage,
    projectRuntimeCharacterFields,
    unsetPrivateFields,
    charaFormatData,
    buildV1StoredCard,
    calculateDataSize,
    toShallow,
    resolveCharacterEditFieldPath,
    processUnsetSentinels,
    applyCharacterMergeUpdate,
    convertWorldInfoToCharacterBook,
    removeBundledSkillsFromExport,
} from '../src/characters/transforms.js';

describe('buildV1StoredCard', () => {
    test('strips placeholder creator notes and constructs chat from passed name (including Gradio char_name)', () => {
        const card = buildV1StoredCard({
            name: 'Pygmalion Hero',
            description: 'A brave wanderer.',
            creator_notes: 'Useful context. Creator\'s notes go here.',
            personality: '',
            first_mes: 'Greetings, traveler.',
            mes_example: '<START>\n{{user}}: Hi\n{{char}}: Hello.',
            scenario: 'At the harbor',
            talkativeness: 0.7,
            creator: 'Author',
            tags: 'fantasy, adventure',
        });

        expect(card.spec).toBe('chara_card_v2');
        expect(card.spec_version).toBe('2.0');
        expect(card.avatar).toBe('none');
        expect(card.chat).toMatch(/^Pygmalion Hero - \d{4}-\d{2}-\d{2}@/);
        expect(card.chat).not.toContain('undefined - ');
        expect(typeof card.create_date).toBe('string');
        expect(card.create_date.length).toBeGreaterThan(0);

        expect(card.data.name).toBe('Pygmalion Hero');
        expect(card.data.description).toBe('A brave wanderer.');
        expect(card.data.creator_notes).toBe('Useful context. ');
        expect(card.data.first_mes).toBe('Greetings, traveler.');
        expect(card.data.mes_example).toBe('<START>\n{{user}}: Hi\n{{char}}: Hello.');
        expect(card.data.scenario).toBe('At the harbor');
        expect(card.data.creator).toBe('Author');
        expect(card.data.tags).toEqual(['fantasy', 'adventure']);
        expect(card.data.extensions.talkativeness).toBe(0.7);
        expect(card.name).toBeUndefined();
        expect(card.creatorcomment).toBeUndefined();
        expect(card.json_data).toBeUndefined();
    });

    test('prefers creatorcomment over creator_notes and clears exact placeholder string', () => {
        const fromNotesOnly = buildV1StoredCard({
            name: 'Aria',
            creator_notes: 'Creator\'s notes go here.',
        });
        expect(fromNotesOnly.data.creator_notes).toBe('');
        expect(fromNotesOnly.data.extensions.talkativeness).toBe(0.5);
        expect(fromNotesOnly.data.tags).toEqual([]);

        const withLegacyComment = buildV1StoredCard({
            name: 'Aria',
            creatorcomment: 'Legacy author note',
            creator_notes: 'Creator\'s notes go here.',
        });
        expect(withLegacyComment.data.creator_notes).toBe('Legacy author note');
    });
});

describe('projectRuntimeCharacterFields and getCharaCardV2', () => {
    test('sets missing chat to empty string without minting timestamp, strips json_data, and fills defaults', () => {
        const runtime = projectRuntimeCharacterFields({
            json_data: '{"stale":true}',
            data: {
                name: 'Seraphina',
            },
        });

        expect(runtime.json_data).toBeUndefined();
        expect(runtime.chat).toBe('');
        expect(runtime.name).toBe('Seraphina');
        expect(runtime.description).toBe('');
        expect(runtime.personality).toBe('');
        expect(runtime.scenario).toBe('');
        expect(runtime.first_mes).toBe('');
        expect(runtime.mes_example).toBe('');
        expect(runtime.talkativeness).toBe(0.5);
        expect(runtime.fav).toBe(false);
        expect(runtime.tags).toEqual([]);
    });

    test('preserves existing chat and projects explicit V2 values via getCharaCardV2 without directories arg', () => {
        const runtime = getCharaCardV2({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            chat: 'Seraphina - 2026-01-01@00h00m00s000ms',
            json_data: '{"ignore":1}',
            data: {
                name: 'Seraphina',
                description: 'Desc',
                tags: ['mage'],
                extensions: {
                    talkativeness: 0.85,
                    fav: true,
                },
            },
        }, false);

        expect(runtime.json_data).toBeUndefined();
        expect(runtime.chat).toBe('Seraphina - 2026-01-01@00h00m00s000ms');
        expect(runtime.create_date).toBeUndefined();
        expect(runtime.talkativeness).toBe(0.85);
        expect(runtime.fav).toBe(true);
        expect(runtime.tags).toEqual(['mage']);
    });
});

describe('charaFormatData, convertToV2, getStoredCharaCardV2, and normalizeCharacterCardForStorage', () => {
    test('charaFormatData produces canonical V2 card while preserving data.character_book and unknown extension keys', () => {
        const embeddedBook = {
            name: 'Embedded Lore',
            entries: [{ id: 1, keys: ['beacon'], content: 'Harbor beacon', enabled: true }],
            extensions: { customBookFlag: true },
        };
        const formatted = charaFormatData({
            json_data: JSON.stringify({
                foreign_root_key: 'keep-root',
                data: {
                    character_book: embeddedBook,
                    extensions: {
                        custom_ext: { nested: 'from-json', keepMe: true },
                    },
                },
            }),
            ch_name: 'Beacon Keeper',
            description: 'Keeps the harbor lit.',
            personality: 'Steady',
            scenario: 'Stormy night',
            first_mes: 'Mind the steps.',
            mes_example: '',
            creator_notes: 'Author notes',
            system_prompt: 'System override',
            post_history_instructions: 'Post history',
            tags: 'harbor, keeper, ',
            creator: 'Maker',
            character_version: '1.2',
            alternate_greetings: ['Alt greeting'],
            extensions: JSON.stringify({
                custom_ext: { nested: 'from-form', added: 2 },
                another_plugin: { active: true },
            }),
            talkativeness: 0.9,
            fav: 'true',
            world: 'Harbor World',
            depth_prompt_prompt: 'Keep watch',
            depth_prompt_depth: '6',
            depth_prompt_role: 'assistant',
        });

        expect(formatted.spec).toBe('chara_card_v2');
        expect(formatted.spec_version).toBe('2.0');
        expect(formatted.foreign_root_key).toBe('keep-root');
        expect(formatted.json_data).toBeUndefined();
        expect(formatted.name).toBeUndefined();
        expect(formatted.extensions).toBeUndefined();
        expect(formatted.data.character_book).toEqual(embeddedBook);
        expect(formatted.data.tags).toEqual(['harbor', 'keeper']);
        expect(formatted.data.alternate_greetings).toEqual(['Alt greeting']);
        expect(formatted.data.extensions.custom_ext).toEqual({
            nested: 'from-form',
            keepMe: true,
            added: 2,
        });
        expect(formatted.data.extensions.another_plugin).toEqual({ active: true });
        expect(formatted.data.extensions.talkativeness).toBe(0.9);
        expect(formatted.data.extensions.fav).toBe(true);
        expect(formatted.data.extensions.world).toBe('Harbor World');
        expect(formatted.data.extensions.depth_prompt).toEqual({
            prompt: 'Keep watch',
            depth: 6,
            role: 'assistant',
        });
    });

    test('convertToV2 and getStoredCharaCardV2 normalize V1 and V2 payloads without directories arg', () => {
        const v1 = {
            name: 'Marin',
            description: 'Sailor',
            creatorcomment: 'Built for sea',
            chat: '',
            data: {
                character_book: { name: 'Ship Log', entries: [] },
                extensions: { custom_plugin: { enabled: true } },
            },
        };

        const converted = convertToV2(v1);
        expect(converted.spec).toBe('chara_card_v2');
        expect(converted.chat).toBe('');
        expect(converted.data.name).toBe('Marin');
        expect(converted.data.creator_notes).toBe('Built for sea');
        expect(converted.data.character_book).toEqual({ name: 'Ship Log', entries: [], extensions: {} });
        expect(converted.data.extensions.custom_plugin).toEqual({ enabled: true });

        const storedWithHoist = getStoredCharaCardV2({ ...v1 });
        expect(typeof storedWithHoist.create_date).toBe('string');

        const storedWithoutHoist = getStoredCharaCardV2({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            name: 'Stale Root',
            data: {
                name: 'Canonical Name',
                character_book: { name: 'Ship Log', entries: [] },
                extensions: { custom_plugin: { mode: 'canonical' } },
            },
            extensions: { custom_plugin: { mode: 'stale' }, legacy_only: 1 },
        }, false);
        expect(storedWithoutHoist.create_date).toBeUndefined();
        expect(storedWithoutHoist.name).toBeUndefined();
        expect(storedWithoutHoist.extensions).toBeUndefined();
        expect(storedWithoutHoist.data.name).toBe('Canonical Name');
        expect(storedWithoutHoist.data.extensions.custom_plugin).toEqual({ mode: 'canonical' });
        expect(storedWithoutHoist.data.extensions.legacy_only).toBe(1);
    });

    test('normalizeCharacterCardForStorage normalizes V1/V2 JSON strings and leaves non-object inputs unchanged', () => {
        expect(normalizeCharacterCardForStorage('')).toBe('');
        expect(normalizeCharacterCardForStorage('not-json')).toBe('not-json');
        expect(normalizeCharacterCardForStorage('[1,2,3]')).toBe('[1,2,3]');

        const normalizedV1 = JSON.parse(normalizeCharacterCardForStorage(JSON.stringify({
            name: 'V1 Card',
            description: 'From V1',
            tags: 'one, two',
        })));
        expect(normalizedV1.spec).toBe('chara_card_v2');
        expect(normalizedV1.name).toBeUndefined();
        expect(normalizedV1.data.name).toBe('V1 Card');
        expect(normalizedV1.data.tags).toEqual(['one', 'two']);
        expect(normalizedV1.chat).toBe('');

        const normalizedV2 = JSON.parse(normalizeCharacterCardForStorage(JSON.stringify({
            spec: 'chara_card_v2',
            name: 'Stale',
            data: {
                name: 'Canonical',
                character_book: { name: 'Lore', entries: [] },
                extensions: { custom: { v: 1 } },
            },
        })));
        expect(normalizedV2.name).toBeUndefined();
        expect(normalizedV2.data.name).toBe('Canonical');
        expect(normalizedV2.data.character_book).toEqual({ name: 'Lore', entries: [], extensions: {} });
        expect(normalizedV2.data.extensions.custom).toEqual({ v: 1 });
    });

    test('toStoredV2Character prioritizes canonical data fields over stale legacy roots and normalizes character_book', () => {
        expect(toStoredV2Character(null)).toBeNull();
        expect(toStoredV2Character([1, 2])).toEqual([1, 2]);

        const stored = toStoredV2Character({
            spec: 'chara_card_v2',
            json_data: '{"stale":true}',
            name: 'Stale Root',
            creatorcomment: 'Fallback Comment',
            fav: 'true',
            tags: 'alpha, beta',
            data: {
                name: 'Canonical Name',
                character_book: { name: 'Book' },
                extensions: { talkativeness: 0.7 },
            },
        });

        expect(stored.json_data).toBeUndefined();
        expect(stored.name).toBeUndefined();
        expect(stored.creatorcomment).toBeUndefined();
        expect(stored.fav).toBeUndefined();
        expect(stored.tags).toBeUndefined();
        expect(stored.data.name).toBe('Canonical Name');
        expect(stored.data.creator_notes).toBe('Fallback Comment');
        expect(stored.data.tags).toEqual(['alpha', 'beta']);
        expect(stored.data.extensions.fav).toBe(true);
        expect(stored.data.extensions.talkativeness).toBe(0.7);
        expect(stored.data.character_book).toEqual({ name: 'Book', entries: [], extensions: {} });
    });

    test('unsetPrivateFields removes fav and chat and calculateDataSize sums data values', () => {
        const card = {
            fav: true,
            chat: 'Private Chat',
            data: {
                name: 'Alice',
                description: '12345',
                extensions: { fav: true, world: 'W' },
            },
        };
        unsetPrivateFields(card);
        expect(card.fav).toBeUndefined();
        expect(card.chat).toBeUndefined();
        expect(card.data.extensions.fav).toBe(false);

        expect(calculateDataSize({ a: 'abc', b: 42 })).toBe(5);
        expect(calculateDataSize(null)).toBe(0);
        expect(calculateDataSize(undefined)).toBe(0);
    });
});

describe('toShallow', () => {
    test('normalizes dedicated_personas and filters entries missing avatar or name', () => {
        const shallow = toShallow({
            avatar: 'Alice.png',
            chat: 'Alice - 2026',
            date_added: 100,
            create_date: '2026-01-01',
            date_last_chat: 200,
            chat_size: 10,
            data_size: 50,
            data: {
                name: 'Alice',
                character_version: '1.0',
                creator: 'Bob',
                creator_notes: 'Notes',
                tags: ['tag1'],
                extensions: {
                    fav: true,
                    world: 'Wonderland',
                    luker: {
                        dedicated_personas: [
                            null,
                            'invalid',
                            { avatar: '   ', name: 'Missing Avatar' },
                            { avatar: 'p1.png', name: '  ' },
                            {
                                avatar: '  p2.png  ',
                                name: '  Guard  ',
                                description: 'Desc',
                                position: '2',
                                depth: 4,
                                role: 'bad-number',
                                lorebook: 'GuardBook',
                                title: 'Captain',
                            },
                        ],
                    },
                },
            },
        });

        expect(shallow.shallow).toBe(true);
        expect(shallow.name).toBe('Alice');
        expect(shallow.fav).toBe(true);
        expect(shallow.data.extensions.world).toBe('Wonderland');
        expect(shallow.data.extensions.luker.dedicated_personas).toEqual([
            {
                avatar: 'p2.png',
                name: 'Guard',
                description: 'Desc',
                position: 2,
                depth: 4,
                role: undefined,
                lorebook: 'GuardBook',
                title: 'Captain',
            },
        ]);
    });
});

describe('resolveCharacterEditFieldPath', () => {
    test('maps legacy root fields and passes through canonical paths', () => {
        expect(resolveCharacterEditFieldPath('creatorcomment')).toBe('data.creator_notes');
        expect(resolveCharacterEditFieldPath('world')).toBe('data.extensions.world');
        expect(resolveCharacterEditFieldPath('extensions')).toBe('data.extensions');
        expect(resolveCharacterEditFieldPath('data.description')).toBe('data.description');
        expect(resolveCharacterEditFieldPath('talkativeness')).toBe('data.extensions.talkativeness');
        expect(resolveCharacterEditFieldPath('depth_prompt_depth')).toBe('data.extensions.depth_prompt.depth');
        expect(resolveCharacterEditFieldPath('  ')).toBe('');
        expect(resolveCharacterEditFieldPath('custom_field')).toBe('custom_field');
    });

    test('rejects prototype-chain and empty-segment paths', () => {
        for (const badField of [
            'hasOwnProperty',
            'hasOwnProperty.call',
            'data.extensions.hasOwnProperty.call',
            '__proto__.polluted',
            'data.__proto__.polluted',
            'constructor.prototype.polluted',
            'toString.call',
            'valueOf.call',
            'isPrototypeOf.call',
            '__defineGetter__.call',
            'data..description',
        ]) {
            expect(resolveCharacterEditFieldPath(badField)).toBe('');
        }
    });
});

describe('convertWorldInfoToCharacterBook', () => {
    test('converts entry positions, defaults, and extension fields', () => {
        const book = convertWorldInfoToCharacterBook('Harbor World', {
            0: {
                uid: 10,
                key: ['beacon'],
                keysecondary: ['fog'],
                comment: 'Beacon entry',
                content: 'Lights the harbor.',
                constant: true,
                selective: true,
                order: 100,
                disable: false,
                position: 0,
                excludeRecursion: true,
                displayIndex: 1,
                probability: 80,
                useProbability: true,
                depth: 2,
                selectiveLogic: 1,
                outletName: 'out1',
                group: 'grp',
                groupOverride: true,
                groupWeight: 50,
                preventRecursion: true,
                delayUntilRecursion: true,
                scanDepth: 5,
                matchWholeWords: true,
                useGroupScoring: true,
                caseSensitive: false,
                automationId: 'auto-1',
                role: 1,
                vectorized: true,
                sticky: 3,
                cooldown: 2,
                delay: 1,
                matchPersonaDescription: true,
                matchCharacterDescription: true,
                matchCharacterPersonality: true,
                matchCharacterDepthPrompt: true,
                matchScenario: true,
                matchCreatorNotes: true,
                triggers: ['normal'],
                ignoreBudget: true,
                extensions: { custom_wi: 'kept' },
            },
            1: {
                uid: 11,
                key: ['dock'],
                keysecondary: [],
                comment: 'Dock entry',
                content: 'Wooden pier.',
                constant: false,
                selective: false,
                order: 200,
                disable: true,
                position: 4,
                excludeRecursion: false,
                displayIndex: 2,
            },
        });

        expect(book.name).toBe('Harbor World');
        expect(book.extensions).toEqual({});
        expect(book.entries).toHaveLength(2);

        expect(book.entries[0]).toEqual({
            id: 10,
            keys: ['beacon'],
            secondary_keys: ['fog'],
            comment: 'Beacon entry',
            content: 'Lights the harbor.',
            constant: true,
            selective: true,
            insertion_order: 100,
            enabled: true,
            position: 'before_char',
            use_regex: true,
            extensions: {
                custom_wi: 'kept',
                position: 0,
                exclude_recursion: true,
                display_index: 1,
                probability: 80,
                useProbability: true,
                depth: 2,
                selectiveLogic: 1,
                outlet_name: 'out1',
                group: 'grp',
                group_override: true,
                group_weight: 50,
                prevent_recursion: true,
                delay_until_recursion: true,
                scan_depth: 5,
                match_whole_words: true,
                use_group_scoring: true,
                case_sensitive: false,
                automation_id: 'auto-1',
                role: 1,
                vectorized: true,
                sticky: 3,
                cooldown: 2,
                delay: 1,
                match_persona_description: true,
                match_character_description: true,
                match_character_personality: true,
                match_character_depth_prompt: true,
                match_scenario: true,
                match_creator_notes: true,
                triggers: ['normal'],
                ignore_budget: true,
            },
        });

        expect(book.entries[1].enabled).toBe(false);
        expect(book.entries[1].position).toBe('after_char');
        expect(book.entries[1].extensions.position).toBe(4);
        expect(book.entries[1].extensions.depth).toBe(4);
        expect(book.entries[1].extensions.probability).toBeNull();
        expect(book.entries[1].extensions.triggers).toEqual([]);
        expect(book.entries[1].extensions.ignore_budget).toBe(false);
    });
});

describe('removeBundledSkillsFromExport', () => {
    test('strips embedded_skills_source from card and all bound preset locations while keeping sibling fields', () => {
        const makePreset = (temp) => ({
            temperature: temp,
            extensions: {
                other: true,
                luker: {
                    embedded_skills_source: { version: 1, items: [] },
                    keep_preset_flag: 'yes',
                },
            },
        });

        const char = {
            data: {
                name: 'Alice',
                extensions: {
                    luker: {
                        embedded_skills_source: { version: 1, items: [] },
                        dedicated_personas: [{ avatar: 'p.png', name: 'P' }],
                        chat_completion_preset: {
                            defaultPresetName: 'Night Watch',
                            presets: [
                                { name: 'Night Watch', preset: makePreset(0.8) },
                                { name: 'Plain', preset: { temperature: 1 } },
                            ],
                            preset: makePreset(0.9),
                        },
                        bound_preset: makePreset(0.5),
                        preset: makePreset(0.6),
                    },
                },
            },
        };

        removeBundledSkillsFromExport(char);

        const luker = char.data.extensions.luker;
        expect(luker.embedded_skills_source).toBeUndefined();
        expect(luker.dedicated_personas).toEqual([{ avatar: 'p.png', name: 'P' }]);
        expect(luker.chat_completion_preset.presets[0].preset.extensions.luker.embedded_skills_source).toBeUndefined();
        expect(luker.chat_completion_preset.presets[0].preset.extensions.luker.keep_preset_flag).toBe('yes');
        expect(luker.chat_completion_preset.presets[0].preset.temperature).toBe(0.8);
        expect(luker.chat_completion_preset.presets[1].preset).toEqual({ temperature: 1 });
        expect(luker.chat_completion_preset.preset.extensions.luker.embedded_skills_source).toBeUndefined();
        expect(luker.bound_preset.extensions.luker.embedded_skills_source).toBeUndefined();
        expect(luker.preset.extensions.luker.embedded_skills_source).toBeUndefined();
    });
});

describe('processUnsetSentinels and applyCharacterMergeUpdate V1 canonicalization', () => {
    test('removes UNSET_SENTINEL keys in nested objects and arrays and canonicalizes V1 before merge', () => {
        const target = { keep: 1, drop: 'x', list: [{ id: 1, stale: 'y' }] };
        processUnsetSentinels(target, { drop: UNSET_SENTINEL, list: [{ stale: UNSET_SENTINEL }] });
        expect(target).toEqual({ keep: 1, list: [{ id: 1 }] });

        const v1 = { name: 'Legacy', description: 'Old', tags: 'a' };
        const updated = applyCharacterMergeUpdate(v1, {
            data: { description: 'New', extensions: { custom: { a: 1, b: UNSET_SENTINEL } } },
        }, ['data.extensions.custom']);
        expect(updated.spec).toBe('chara_card_v2');
        expect(updated.data.name).toBe('Legacy');
        expect(updated.data.description).toBe('New');
        expect(updated.data.extensions.custom).toEqual({ a: 1 });

        const origHasOwn = Object.prototype.hasOwnProperty;
        try {
            const protoPayload = JSON.parse(`{"__proto__":{"hasOwnProperty":"${UNSET_SENTINEL}"}}`);
            processUnsetSentinels({}, protoPayload);
            expect(Object.prototype.hasOwnProperty).toBe(origHasOwn);
        } finally {
            if (!Object.prototype.hasOwnProperty) {
                Object.defineProperty(Object.prototype, 'hasOwnProperty', {
                    value: origHasOwn,
                    writable: true,
                    configurable: true,
                });
            }
        }
    });
});
