// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect } from '@jest/globals';
import {
    applyQuickTier,
    detectQuickTier,
    describeQuickTiers,
    listQuickTierChoices,
    validateSettingsDef,
    validateQuickTiers,
} from '../../public/scripts/lens-shared/settings-schema/core.js';
import { createSampleDef } from './_sample-def.js';

describe('quickTiers apply / detect round trip', () => {
    test('the sample declaration is valid', () => {
        const { def } = createSampleDef();
        expect(validateSettingsDef(def)).toEqual({ ok: true, errors: [] });
    });

    test.each(['off', 'light', 'balanced', 'fine'])('apply(%s) then detect returns the same tier', async (tierId) => {
        const { def } = createSampleDef({ settings: { enabled: true, updateEvery: 9 } });
        expect(detectQuickTier(def)).toBe('');
        expect(await applyQuickTier(def, tierId)).toBe(true);
        expect(detectQuickTier(def)).toBe(tierId);
    });

    test('every tier survives switching from every other tier', async () => {
        const { def } = createSampleDef();
        const ids = def.quickTiers.tiers.map((t) => t.id);
        for (const from of ids) {
            for (const to of ids) {
                await applyQuickTier(def, from);
                await applyQuickTier(def, to);
                expect(detectQuickTier(def)).toBe(to);
            }
        }
    });

    test('settings that match no tier detect as custom (empty id)', async () => {
        const { def, store } = createSampleDef();
        await applyQuickTier(def, 'balanced');
        store.set('updateEvery', 7);
        expect(detectQuickTier(def)).toBe('');
        expect(describeQuickTiers(def)).toMatchObject({ tierId: '', enabled: true });
    });

    test('an unknown tier id is refused and changes nothing', async () => {
        const { def, settings } = createSampleDef();
        const before = JSON.stringify(settings);
        expect(await applyQuickTier(def, 'nope')).toBe(false);
        expect(JSON.stringify(settings)).toBe(before);
    });

    test('a throwing detect is reported as custom instead of throwing', () => {
        const { def } = createSampleDef();
        def.quickTiers.detect = () => { throw new Error('boom'); };
        expect(detectQuickTier(def)).toBe('');
    });

    test('detect returning an id that is not a declared tier is treated as custom', () => {
        const { def } = createSampleDef();
        def.quickTiers.detect = () => 'ghost';
        expect(detectQuickTier(def)).toBe('');
    });

    test('describeQuickTiers reports enabled state from the off tier', async () => {
        const { def } = createSampleDef();
        await applyQuickTier(def, 'off');
        expect(describeQuickTiers(def).enabled).toBe(false);
        await applyQuickTier(def, 'fine');
        expect(describeQuickTiers(def)).toMatchObject({ tierId: 'fine', enabled: true, statusText: 'Fine' });
    });

    test('hidden tiers are applied and detected but not offered', async () => {
        const { def } = createSampleDef();
        def.quickTiers.tiers.push({ id: 'managed', label: 'Managed', hidden: true, apply: (s) => { s.set('enabled', true); s.set('updateEvery', 5); } });
        const prevDetect = def.quickTiers.detect;
        def.quickTiers.detect = (s) => (s.get('enabled') && s.get('updateEvery') === 5 ? 'managed' : prevDetect(s));
        await applyQuickTier(def, 'managed');
        expect(detectQuickTier(def)).toBe('managed');
        expect(listQuickTierChoices(def).map((c) => c.value)).toEqual(['off', 'light', 'balanced', 'fine']);
    });

    test('validation rejects malformed quickTiers', () => {
        const { def } = createSampleDef();
        const one = { ...def.quickTiers, tiers: [def.quickTiers.tiers[0]] };
        expect(validateQuickTiers(one).join(' ')).toMatch(/at least two/);
        expect(validateQuickTiers({ ...def.quickTiers, detect: undefined }).join(' ')).toMatch(/detect must be a function/);
        const dup = { ...def.quickTiers, tiers: [def.quickTiers.tiers[0], def.quickTiers.tiers[0]] };
        expect(validateQuickTiers(dup).join(' ')).toMatch(/declared twice/);
        expect(validateQuickTiers({ ...def.quickTiers, capture: () => ({}) }).join(' ')).toMatch(/declared together/);
    });
});
