// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Structural tests for the configuration field registry (`CONFIG_FIELDS`).
 */

import { describe, test, expect } from '@jest/globals';

import { CONFIG_FIELDS } from '../../public/scripts/extensions/memory-graph/settings-fields.js';
import { DEFAULT_EXTRACT_TEMPLATE, DEFAULT_RECALL_ROUTE_SYSTEM_PROMPT } from '../../public/scripts/extensions/memory-graph/default-prompts.js';

describe('CONFIG_FIELDS registry', () => {
    test('registers exactly 24 fields', () => {
        expect(Object.keys(CONFIG_FIELDS)).toHaveLength(24);
        expect(CONFIG_FIELDS['settings.includeWorldInfoWithPreset']).toBeUndefined();
        expect(CONFIG_FIELDS['settings.extractIncludeWorldInfo']).toMatchObject({
            key: 'extractIncludeWorldInfo',
            group: 'extraction',
            kind: 'bool',
            defaultValue: true,
        });
        expect(CONFIG_FIELDS['settings.recallIncludeWorldInfo']).toMatchObject({
            key: 'recallIncludeWorldInfo',
            group: 'recall',
            kind: 'bool',
            defaultValue: true,
        });
        expect(CONFIG_FIELDS['settings.extractMaxContinuations']).toMatchObject({
            key: 'extractMaxContinuations',
            group: 'extraction',
            kind: 'int',
            defaultValue: 3,
            min: 0,
        });
        expect(CONFIG_FIELDS['settings.extractMaxContinuations'].max).toBeUndefined();
    });

    test('every entry key matches its full settings path and has a non-empty summary without semicolons', () => {
        for (const [path, def] of Object.entries(CONFIG_FIELDS)) {
            expect(path.startsWith('settings.')).toBe(true);
            expect(def.path).toBe(path);
            expect(path).toBe(`settings.${def.key}`);
            expect(typeof def.summary).toBe('string');
            expect(def.summary.trim().length).toBeGreaterThan(0);
            expect(def.summary).not.toContain(';');
            expect(typeof def.label).toBe('string');
            expect(def.label).not.toContain(';');
        }
    });

    test('extractTemplate declares the template markers and prompt defaults match code constants', () => {
        expect(CONFIG_FIELDS['settings.extractTemplate'].markers).toEqual(['{{nodes}}', '{{edges}}']);
        expect(CONFIG_FIELDS['settings.extractTemplate'].defaultValue).toBe(DEFAULT_EXTRACT_TEMPLATE);
        expect(CONFIG_FIELDS['settings.recallRouteSystemPrompt'].defaultValue).toBe(DEFAULT_RECALL_ROUTE_SYSTEM_PROMPT);
    });

    test('extractContextTurns bounds and extractMode enum match settings contract', () => {
        expect(CONFIG_FIELDS['settings.extractContextTurns'].min).toBe(1);
        expect(CONFIG_FIELDS['settings.extractContextTurns'].max).toBe(32);
        expect(CONFIG_FIELDS['settings.extractMode'].values).toEqual(['oneshot', 'crawl']);
    });
});
