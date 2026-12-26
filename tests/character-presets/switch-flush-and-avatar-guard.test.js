// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import {
    flushPreviousCardBoundPresetBeforeSwitch,
    resolveCharacterBoundCaptureTarget,
} from '../../public/scripts/character/character-bound-preset-state-sync.js';
import { readCharacterBoundStateRaw } from '../../public/scripts/character/presets-core.js';
import { decodeCardBoundOptionValue, encodeCardBoundOptionValue } from '../../public/scripts/lib/preset-ref-codec.js';

function makeChar(avatar, presets) {
    return {
        avatar,
        name: avatar.replace(/\.png$/i, ''),
        data: {
            extensions: {
                luker: {
                    chat_completion_preset: {
                        presets,
                        defaultPresetName: presets[0]?.name ?? null,
                    },
                },
            },
        },
    };
}

describe('2.2 resolveCharacterBoundCaptureTarget strict avatar verification', () => {
    test('captures target when decoded ghost avatar matches active this_chid character', () => {
        const alice = makeChar('alice.png', [{ name: 'RP', preset: { temperature: 0.4 } }]);
        const bob = makeChar('bob.png', [{ name: 'RP', preset: { temperature: 0.9 } }]);
        const ghostValue = encodeCardBoundOptionValue('alice.png', 'RP');

        const resolved = resolveCharacterBoundCaptureTarget({
            ghost: { name: 'RP', ghostValue, body: { temperature: 0.4 } },
            characters: [alice, bob],
            thisChid: 0,
            owner: null,
            readCharacterBoundStateRaw,
            decodeCardBoundOptionValue,
        });

        expect(resolved).not.toBeNull();
        expect(resolved.character).toBe(alice);
        expect(resolved.id).toBe(0);
        expect(resolved.name).toBe('RP');
        expect(resolved.slot.preset.temperature).toBe(0.4);
    });

    test('refuses cross-character write when this_chid already moved to another character with a same-name slot', () => {
        const alice = makeChar('alice.png', [{ name: 'RP', preset: { temperature: 0.4 } }]);
        const bob = makeChar('bob.png', [{ name: 'RP', preset: { temperature: 0.9 } }]);
        const aliceGhostValue = encodeCardBoundOptionValue('alice.png', 'RP');

        const resolved = resolveCharacterBoundCaptureTarget({
            ghost: { name: 'RP', ghostValue: aliceGhostValue, body: { temperature: 0.4 } },
            characters: [alice, bob],
            thisChid: 1, // Switched to Bob while DOM ghost still belongs to Alice
            owner: null,
            readCharacterBoundStateRaw,
            decodeCardBoundOptionValue,
        });

        expect(resolved).toBeNull();
    });

    test('returns null on undecodable ghostValue, missing avatar, or mismatched explicit owner', () => {
        const alice = makeChar('alice.png', [{ name: 'RP', preset: { temperature: 0.4 } }]);
        const bob = makeChar('bob.png', [{ name: 'RP', preset: { temperature: 0.9 } }]);

        expect(resolveCharacterBoundCaptureTarget({
            ghost: { name: 'RP', ghostValue: '0', body: { temperature: 0.4 } },
            characters: [alice, bob],
            thisChid: 0,
            owner: null,
            readCharacterBoundStateRaw,
            decodeCardBoundOptionValue,
        })).toBeNull();

        expect(resolveCharacterBoundCaptureTarget({
            ghost: { name: 'RP', ghostValue: encodeCardBoundOptionValue('ghost.png', 'RP'), body: {} },
            characters: [alice, bob],
            thisChid: 0,
            owner: null,
            readCharacterBoundStateRaw,
            decodeCardBoundOptionValue,
        })).toBeNull();

        expect(resolveCharacterBoundCaptureTarget({
            ghost: { name: 'RP', ghostValue: encodeCardBoundOptionValue('alice.png', 'RP'), body: {} },
            characters: [alice, bob],
            thisChid: 0,
            owner: { character: bob, source: {} },
            readCharacterBoundStateRaw,
            decodeCardBoundOptionValue,
        })).toBeNull();
    });
});

describe('2.2 flushPreviousCardBoundPresetBeforeSwitch', () => {
    test('holds select on outgoing card-bound option before flushing pending settings save', async () => {
        const prevVal = encodeCardBoundOptionValue('alice.png', 'CardA');
        const events = [];
        const holdSelectValue = jest.fn((val) => {
            events.push(`hold:${val}`);
        });
        const flushPendingSettingsSave = jest.fn(async () => {
            events.push('flush');
        });

        const flushed = await flushPreviousCardBoundPresetBeforeSwitch({
            previousSelectValue: prevVal,
            requestedSelectValue: '0',
            hasOptionValue: (v) => v === prevVal,
            holdSelectValue,
            flushPendingSettingsSave,
            decodeCardBoundOptionValue,
        });

        expect(flushed).toBe(true);
        expect(events).toEqual([`hold:${prevVal}`, 'flush']);
    });

    test('skips flush when previous selection was global, identical to requested, or already removed from DOM', async () => {
        const prevCard = encodeCardBoundOptionValue('alice.png', 'CardA');
        const holdSelectValue = jest.fn();
        const flushPendingSettingsSave = jest.fn(async () => {});

        expect(await flushPreviousCardBoundPresetBeforeSwitch({
            previousSelectValue: '0',
            requestedSelectValue: '1',
            hasOptionValue: () => true,
            holdSelectValue,
            flushPendingSettingsSave,
            decodeCardBoundOptionValue,
        })).toBe(false);

        expect(await flushPreviousCardBoundPresetBeforeSwitch({
            previousSelectValue: prevCard,
            requestedSelectValue: prevCard,
            hasOptionValue: () => true,
            holdSelectValue,
            flushPendingSettingsSave,
            decodeCardBoundOptionValue,
        })).toBe(false);

        expect(await flushPreviousCardBoundPresetBeforeSwitch({
            previousSelectValue: prevCard,
            requestedSelectValue: encodeCardBoundOptionValue('bob.png', 'CardB'),
            hasOptionValue: () => false,
            holdSelectValue,
            flushPendingSettingsSave,
            decodeCardBoundOptionValue,
        })).toBe(false);

        expect(holdSelectValue).not.toHaveBeenCalled();
        expect(flushPendingSettingsSave).not.toHaveBeenCalled();
    });
});

describe('character-bound preset active-state sync', () => {
    const resolveKnownGlobal = jest.fn((name) => {
        const trimmed = String(name || '').trim();
        const known = { default: 'Default', creative: 'Creative' };
        return known[trimmed.toLowerCase()] || '';
    });

    test('updateCharacterBoundPresetActiveState tracks ghost vs global toggles without clearing previousPreset', async () => {
        const {
            updateCharacterBoundPresetActiveState,
            clearCharacterBoundActiveAfterRemoval,
        } = await import('/scripts/character/character-bound-preset-state-sync.js');

        const state = { active: false, previousPreset: '', runtimeOptions: new Map() };
        updateCharacterBoundPresetActiveState({
            state,
            usingCharacterBoundPreset: true,
            oaiSettingsPresetName: 'Default',
            resolveExistingOpenAIPresetName: resolveKnownGlobal,
        });
        expect(state).toMatchObject({ active: true, previousPreset: 'Default' });

        updateCharacterBoundPresetActiveState({
            state,
            usingCharacterBoundPreset: false,
            oaiSettingsPresetName: 'Creative',
            resolveExistingOpenAIPresetName: resolveKnownGlobal,
        });
        expect(state).toMatchObject({ active: false, previousPreset: 'Default' });

        updateCharacterBoundPresetActiveState({
            state,
            usingCharacterBoundPreset: true,
            oaiSettingsPresetName: 'Creative',
            resolveExistingOpenAIPresetName: resolveKnownGlobal,
        });
        expect(state).toMatchObject({ active: true, previousPreset: 'Creative' });

        // Unknown global name must not overwrite existing fallback
        const priorState = { active: false, previousPreset: 'OldFallback', runtimeOptions: new Map() };
        updateCharacterBoundPresetActiveState({
            state: priorState,
            usingCharacterBoundPreset: true,
            oaiSettingsPresetName: 'GhostName',
            resolveExistingOpenAIPresetName: resolveKnownGlobal,
        });
        expect(priorState).toMatchObject({ active: true, previousPreset: 'OldFallback' });

        // clearCharacterBoundActiveAfterRemoval resets active without touching previousPreset
        const activeState = { active: true, previousPreset: 'SomeName', runtimeOptions: new Map() };
        clearCharacterBoundActiveAfterRemoval(activeState);
        expect(activeState).toMatchObject({ active: false, previousPreset: 'SomeName' });
        clearCharacterBoundActiveAfterRemoval(activeState);
        expect(activeState.active).toBe(false);
    });
});
