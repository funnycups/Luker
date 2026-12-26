// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import {
    REASONING_TOKENS,
    REASONING_EFFORT_BY_SOURCE,
    REASONING_EFFORT_LABEL_KEYS,
    REASONING_EFFORT_LABELS,
    getReasoningOptions,
    getReasoningHint,
    supportsReasoningOutput,
    buildReasoningEffortBySource,
} from '../public/scripts/reasoning-effort.js';
import { chat_completion_sources } from '../public/scripts/lib/openai-streaming-reply.js';

const sources = Object.values(chat_completion_sources);

describe('descriptor completeness', () => {
    test('every chat completion source has a descriptor entry', () => {
        expect(sources.length).toBeGreaterThan(0);
        for (const source of sources) {
            expect(REASONING_EFFORT_BY_SOURCE).toHaveProperty(source);
        }
    });

    test('every option is a canonical token and auto is first', () => {
        for (const descriptor of Object.values(REASONING_EFFORT_BY_SOURCE)) {
            for (const option of descriptor.options) {
                expect(REASONING_TOKENS).toContain(option);
            }
            expect(descriptor.options[0] ?? 'auto').toBe('auto');
        }
    });

    test('ai21 exposes no control and no output', () => {
        expect(getReasoningOptions('ai21')).toEqual([]);
        expect(supportsReasoningOutput('ai21')).toBe(false);
    });

    test('xai has no off', () => {
        expect(getReasoningOptions('xai')).not.toContain('off');
    });

    test('openrouter is a varies hint', () => {
        expect(getReasoningHint('openrouter')).toBe('varies');
    });

    test('label key and label tables cover every canonical token', () => {
        for (const token of REASONING_TOKENS) {
            expect(REASONING_EFFORT_LABEL_KEYS).toHaveProperty(token);
            expect(REASONING_EFFORT_LABELS).toHaveProperty(token);
            expect(REASONING_EFFORT_LABELS[token]).not.toBe(REASONING_EFFORT_LABEL_KEYS[token]);
        }
    });
});

describe('buildReasoningEffortBySource', () => {
    test('seeds each source from a valid legacy token and is idempotent', () => {
        const first = buildReasoningEffortBySource('high');
        const second = buildReasoningEffortBySource('high');
        expect(second).toEqual(first);
        expect(first.openai).toBe('high');
        expect(first.deepseek).toBe('high');
    });

    test('falls back to auto where the legacy token is not offered', () => {
        const map = buildReasoningEffortBySource('xhigh');
        expect(map.xai).toBe('xhigh');
        expect(map.cohere).toBe('auto');
    });

    test('normalizes legacy min to minimal', () => {
        const map = buildReasoningEffortBySource('min');
        expect(map.openai).toBe('minimal');
    });

    test('skips sources without options and seeds only reasoning-capable sources', () => {
        expect(buildReasoningEffortBySource('high')).not.toHaveProperty('ai21');
        const autoMap = buildReasoningEffortBySource('auto');
        expect(Object.keys(autoMap)).not.toContain('ai21');
        expect(autoMap.openai).toBe('auto');
    });

    test('exposes full canonical effort options and reasoning output on custom endpoints', () => {
        expect(getReasoningOptions('ai21', { isCustomEndpoint: true })).toEqual(REASONING_TOKENS);
        expect(supportsReasoningOutput('ai21', { isCustomEndpoint: true })).toBe(true);
    });
});
