// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { readCharacterCardData } from '../public/scripts/extensions/stable-diffusion/exploration/source-policy.js';
import { characterDataPatchOperations } from '../public/scripts/lib/character-form-edit.js';

describe('V2-canonical character reads and raw data.name preservation', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
    });

    test('SD source-policy readCharacterCardData prefers V2 data.* fields over stale legacy root properties', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => [],
        }));

        const card = {
            avatar: 'Marin.png',
            name: 'Stale Root Name',
            description: 'Stale Root Description',
            personality: 'Stale Root Personality',
            scenario: 'Stale Root Scenario',
            first_mes: 'Stale Root Greeting',
            creatorcomment: 'Stale Root Comment',
            data: {
                name: 'Canonical V2 Name',
                description: 'Canonical V2 Description',
                personality: 'Canonical V2 Personality',
                scenario: 'Canonical V2 Scenario',
                first_mes: 'Canonical V2 Greeting',
                creator_notes: 'Canonical V2 Notes',
                extensions: { world: 'Harbor Lore' },
            },
        };

        const snapshot = await readCharacterCardData({
            characterId: 0,
            characters: [card],
            getRequestHeaders: () => ({}),
        }, { cardAvatar: 'Marin.png' });

        expect(snapshot.found).toBe(true);
        expect(snapshot.name).toBe('Canonical V2 Name');
        expect(snapshot.description).toBe('Canonical V2 Description');
        expect(snapshot.personality).toBe('Canonical V2 Personality');
        expect(snapshot.scenario).toBe('Canonical V2 Scenario');
        expect(snapshot.firstMessage).toBe('Canonical V2 Greeting');
        expect(snapshot.creatorNotes).toBe('Canonical V2 Notes');
    });

    test('characterDataPatchOperations emits no /data/name patch when data.name stays raw for names with & and HTML', () => {
        const rawCard = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Tom & Jerry <img src=x>',
                description: 'Before edit',
                extensions: {},
            },
        };
        const character = {
            avatar: 'Tom.png',
            name: 'Tom &amp; Jerry ',
            data: {
                name: 'Tom & Jerry <img src=x>',
                description: 'After edit',
                extensions: {},
            },
            json_data: JSON.stringify(rawCard),
        };

        const ops = characterDataPatchOperations(character, character.data);
        expect(ops).toEqual([
            { op: 'add', path: '/data/description', value: 'After edit' },
        ]);
    });
});
