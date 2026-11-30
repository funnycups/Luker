// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';

import {
    assembleRuntimeCharacter,
    calculateDataSize,
    convertToV2,
    getCharaCardV2,
    getStoredCharaCardV2,
    projectRuntimeCharacterFields,
    toStoredV2Character,
} from '../public/scripts/character/runtime-projection.js';

describe('public/scripts/character/runtime-projection.js', () => {
    test('assembles a canonical stored V2 card into the runtime character shape without mutating input', () => {
        const storedV2 = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            unknown_root: { keep: [1, 2, 3] },
            data: {
                name: 'Alice',
                description: 'A calm scholar',
                personality: 'Curious',
                scenario: 'A quiet archive',
                first_mes: 'Welcome to the archive.',
                mes_example: '<START>\n{{user}}: Hi\n{{char}}: Hello.',
                creator_notes: 'Author note',
                system_prompt: 'Stay concise.',
                post_history_instructions: '',
                tags: ['archive', 'scholar'],
                creator: 'Author',
                character_version: '1.0',
                alternate_greetings: ['Second hello.'],
                extensions: {
                    talkativeness: 0.75,
                    fav: true,
                    world: 'Archive Lore',
                    custom_plugin: { enabled: true, items: [1, 2] },
                },
                character_book: {
                    name: 'Embedded Book',
                    entries: [{ keys: ['k'], content: 'book text', enabled: true }],
                },
            },
        };
        const raw = JSON.stringify(storedV2);
        const parsed = JSON.parse(raw);
        const snapshotBefore = structuredClone(parsed);
        const dateAdded = 1700000000123.4;

        const character = assembleRuntimeCharacter({
            parsed,
            raw,
            avatar: 'Alice.png',
            meta: {
                date_added: dateAdded,
                date_last_chat: 1700005555000,
                chat_size: 0,
            },
        });

        // Caller's parsed object is untouched.
        expect(parsed).toEqual(snapshotBefore);

        // Runtime legacy root projections + metadata fields.
        expect(character.avatar).toBe('Alice.png');
        expect(character.json_data).toBe(raw);
        expect(character.name).toBe('Alice');
        expect(character.description).toBe('A calm scholar');
        expect(character.personality).toBe('Curious');
        expect(character.scenario).toBe('A quiet archive');
        expect(character.first_mes).toBe('Welcome to the archive.');
        expect(character.mes_example).toBe('<START>\n{{user}}: Hi\n{{char}}: Hello.');
        expect(character.talkativeness).toBe(0.75);
        expect(character.fav).toBe(true);
        expect(character.tags).toEqual(['archive', 'scholar']);
        expect(character.chat).toBe('');
        expect(character.date_added).toBe(dateAdded);
        expect(character.create_date).toBe(new Date(Math.round(dateAdded)).toISOString());
        expect(character.date_last_chat).toBe(1700005555000);
        expect(character.chat_size).toBe(0);
        expect(character.data_size).toBe(calculateDataSize(character.data));

        // Unknown root keys, extensions, and embedded character_book preserved.
        expect(character.unknown_root).toEqual({ keep: [1, 2, 3] });
        expect(character.data.extensions.custom_plugin).toEqual({ enabled: true, items: [1, 2] });
        expect(character.data.character_book).toEqual({
            name: 'Embedded Book',
            entries: [{ keys: ['k'], content: 'book text', enabled: true }],
            extensions: {},
        });
    });

    test('preserves explicit create_date from stored JSON instead of overwriting with date_added', () => {
        const storedV2 = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            create_date: '2025-05-01T12:00:00.000Z',
            chat: 'Alice - 2025-05-01@12h00m00s000ms',
            data: {
                name: 'Alice',
                description: 'Desc',
            },
        };
        const raw = JSON.stringify(storedV2);
        const character = assembleRuntimeCharacter({
            parsed: JSON.parse(raw),
            raw,
            avatar: 'Alice.png',
            meta: {
                date_added: 1700000000000,
                date_last_chat: 0,
                chat_size: 0,
            },
        });

        expect(character.create_date).toBe('2025-05-01T12:00:00.000Z');
        expect(character.chat).toBe('Alice - 2025-05-01@12h00m00s000ms');
    });

    test('converts V1 cards dropped directly into storage without mutating input or dropping custom extensions', () => {
        const v1 = {
            name: 'Legacy Alice',
            description: 'A V1 card',
            personality: 'Steady',
            scenario: 'Old harbor',
            first_mes: 'Old greeting',
            mes_example: '',
            creatorcomment: 'Legacy note',
            tags: 'sea, harbor',
            fav: true,
            talkativeness: 0,
            unknown_root: { keep: true },
            extensions: {
                legacy_fixture: { keep: true },
            },
            data: {
                character_book: { name: 'Old Log', entries: [] },
            },
        };
        const raw = JSON.stringify(v1);
        const parsed = JSON.parse(raw);
        const snapshotBefore = structuredClone(parsed);

        const character = assembleRuntimeCharacter({
            parsed,
            raw,
            avatar: 'Legacy.png',
            meta: {
                date_added: 1700000000500,
                date_last_chat: 1700000009000,
                chat_size: 0,
            },
        });

        expect(parsed).toEqual(snapshotBefore);
        expect(character.spec).toBe('chara_card_v2');
        expect(character.spec_version).toBe('2.0');
        expect(character.avatar).toBe('Legacy.png');
        expect(character.json_data).toBe(raw);
        expect(character.chat).toBe('');
        expect(character.unknown_root).toEqual({ keep: true });
        expect(character.data.name).toBe('Legacy Alice');
        expect(character.data.description).toBe('A V1 card');
        expect(character.data.creator_notes).toBe('Legacy note');
        expect(character.data.tags).toEqual(['sea', 'harbor']);
        expect(character.data.extensions.fav).toBe(true);
        expect(character.data.extensions.talkativeness).toBe(0);
        expect(character.data.extensions.legacy_fixture).toEqual({ keep: true });
        expect(character.data.character_book).toEqual({ name: 'Old Log', entries: [], extensions: {} });
        expect(character.name).toBe('Legacy Alice');
        expect(character.description).toBe('A V1 card');
        expect(character.fav).toBe(true);
        expect(character.talkativeness).toBe(0);
        expect(character.tags).toEqual(['sea', 'harbor']);
    });

    test('strips stale recursive json_data during normalization and runtime projection', () => {
        const stored = toStoredV2Character({
            spec: 'chara_card_v2',
            json_data: '{"recursive":true}',
            data: { name: 'Clean' },
        });
        expect(stored.json_data).toBeUndefined();

        const projected = projectRuntimeCharacterFields({
            json_data: '{"recursive":true}',
            data: { name: 'Clean' },
        });
        expect(projected.json_data).toBeUndefined();
        expect(projected.chat).toBe('');

        const v1Converted = convertToV2({
            name: 'V1 Clean',
            json_data: '{"recursive":true}',
        });
        expect(v1Converted.json_data).toBeUndefined();
        expect(v1Converted.chat).toBe('');

        const full = getCharaCardV2(getStoredCharaCardV2({
            spec: 'chara_card_v2',
            json_data: '{"stale":true}',
            data: { name: 'Clean' },
        }, false), false);
        expect(full.json_data).toBeUndefined();
        expect(full.name).toBe('Clean');
    });

    test('preserves literal __proto__ JSON keys as own properties without mutating object prototypes', () => {
        const raw = '{"spec":"chara_card_v2","spec_version":"2.0","data":{"name":"Proto","extensions":{"__proto__":{"polluted":true}}}}';
        const parsed = JSON.parse(raw);

        const character = assembleRuntimeCharacter({
            parsed,
            raw,
            avatar: 'Proto.png',
            meta: { date_added: 1700000000000, date_last_chat: 0, chat_size: 0 },
        });

        expect(Object.prototype.hasOwnProperty.call(character.data.extensions, '__proto__')).toBe(true);
        expect(Object.getPrototypeOf(character.data.extensions)).toBe(Object.prototype);
        expect(character.data.extensions['__proto__']).toEqual({ polluted: true });
        expect(({}).polluted).toBeUndefined();
    });
});
