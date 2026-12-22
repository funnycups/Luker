import { describe, test, expect } from '@jest/globals';

import {
    normalizeAdvancedSettings,
    normalizeCrawlCandidateLimit,
} from '../../public/scripts/extensions/memory-graph/advanced-settings.js';
import { CONFIG_FIELDS } from '../../public/scripts/extensions/memory-graph/settings-fields.js';

const FIELD = CONFIG_FIELDS['settings.extractCrawlCandidateLimit'];

describe('crawl candidate limit 0 = unlimited', () => {
    test('preserves 0 in both string and number form', () => {
        expect(normalizeCrawlCandidateLimit(0)).toBe(0);
        expect(normalizeCrawlCandidateLimit('0')).toBe(0);
    });

    test('preserves 0 through settings normalization', () => {
        expect(normalizeAdvancedSettings({ extractCrawlCandidateLimit: 0 }, {}).extractCrawlCandidateLimit).toBe(0);
    });

    test('clamps positive values and falls back on invalid input', () => {
        expect(normalizeCrawlCandidateLimit(40)).toBe(40);
        expect(normalizeCrawlCandidateLimit(150)).toBe(100);
        expect(normalizeCrawlCandidateLimit(-1)).toBe(40);
        expect(normalizeCrawlCandidateLimit('')).toBe(40);
        expect(normalizeCrawlCandidateLimit('nope')).toBe(40);
    });

    test('negative values fall back during settings normalization', () => {
        expect(normalizeAdvancedSettings({ extractCrawlCandidateLimit: -1 }, {}).extractCrawlCandidateLimit).toBe(40);
    });

    test('registry declares 0..100 bounds for extractCrawlCandidateLimit', () => {
        expect(FIELD.min).toBe(0);
        expect(FIELD.max).toBe(100);
    });
});
