// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import { runRules, listRules, baseRules } from '../../public/scripts/extensions/workbench/model/suggest.js';

const ids = (list) => list.map(s => s.id);

describe('workbench suggest rules & SuggestRuleProvider registry integration', () => {
    test('quiet snapshot gives no suggestions with zero providers', () => {
        expect(runRules({})).toEqual([]);
        expect(runRules({
            preset: { name: 'p', prompts: [{ id: 1, name: 'Style', text: 'Completely unique style prompt text.', enabled: true }] },
            card: { pending: 0 },
        })).toEqual([]);
    });

    test('core preset.dup is off by default and matches only exact whitespace-normalized duplicates', () => {
        const shortText = 'Stay concise';
        const exactSnap = {
            preset: {
                name: 'p',
                prompts: [
                    { id: 1, name: 'Style', text: shortText, enabled: true },
                    { id: 2, name: 'Style 2', text: '  Stay   concise\n', enabled: true },
                ],
            },
        };

        expect(ids(runRules(exactSnap))).toEqual([]);
        expect(ids(runRules(exactSnap, { enabled: { 'preset.dup': true } }))).toEqual(['preset.dup']);

        const nearText = 'Write vivid prose focusing on sensory details and avoid modern slang.';
        const nearSnap = {
            preset: {
                name: 'p',
                prompts: [
                    { id: 1, name: 'Style', text: nearText, enabled: true },
                    { id: 2, name: 'Style 2', text: `${nearText} Keep it brief.`, enabled: true },
                ],
            },
        };
        expect(ids(runRules(nearSnap, { enabled: { 'preset.dup': true } }))).toEqual([]);
        expect(baseRules().map(r => r.id)).toEqual(['preset.dup']);
    });

    test('integrates SuggestRuleProvider rules and respects enabled/dismissed state', () => {
        const provider = {
            id: 'mock-ext',
            rules: [
                {
                    id: 'ext.highLoad',
                    tone: 'memory',
                    name: 'High load',
                    when: 'load > 100',
                    defaultOn: true,
                    check: (snap) => (snap.ext?.load > 100
                        ? {
                            text: `Load is ${snap.ext.load}`,
                            why: 'Load exceeded 100',
                            source: 'Mock extension',
                            sig: `${Math.round(snap.ext.load / 50)}`,
                            actions: [],
                        }
                        : null),
                },
            ],
        };

        const allRules = listRules([provider]);
        expect(allRules.map(r => r.id)).toContain('ext.highLoad');

        const snap = { ext: { load: 160 } };
        expect(ids(runRules(snap, { providers: [provider] }))).toEqual(['ext.highLoad']);
        expect(ids(runRules(snap, { enabled: { 'ext.highLoad': false }, providers: [provider] }))).toEqual([]);
        expect(ids(runRules(snap, { dismissed: { 'ext.highLoad': '3' }, providers: [provider] }))).toEqual([]);
        expect(ids(runRules({ ext: { load: 260 } }, { dismissed: { 'ext.highLoad': '3' }, providers: [provider] }))).toEqual(['ext.highLoad']);
    });
});
