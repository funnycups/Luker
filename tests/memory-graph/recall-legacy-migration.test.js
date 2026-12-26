/**
 * Migration test for the recall-method collapse from 4 hybrid modes to 2
 * (LLM/RAG). Verifies `normalizeLegacyRecallSettings` in main.js maps every
 * legacy `recallMethod` value to its new shape and strips dropped fields.
 *
 * Uses the same heavy-mock harness as session-commit-anchor.test.js because
 * main.js executes browser-binding code at module load. The helper itself is
 * pure — we just need to be able to import it.
 */

import { describe, test, expect, beforeAll } from '@jest/globals';
import './_mocks/main-module-stack.js';

let normalizeLegacyRecallSettings;

beforeAll(async () => {
    const mod = await import('../../public/scripts/extensions/memory-graph/main.js');
    normalizeLegacyRecallSettings = mod.normalizeLegacyRecallSettings;
});

describe('normalizeLegacyRecallSettings', () => {
    test('hybrid → rag (no toggles)', () => {
        const s = { recallMethod: 'hybrid' };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('rag');
        expect(s.ragUseRerank).toBe(false);
        expect(s.ragUseQueryRewrite).toBe(false);
    });

    test('hybrid_rerank → rag + ragUseRerank=true', () => {
        const s = { recallMethod: 'hybrid_rerank' };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('rag');
        expect(s.ragUseRerank).toBe(true);
        expect(s.ragUseQueryRewrite).toBe(false);
    });

    test('hybrid_llm → rag (no toggles; second-stage LLM finalize was not query rewrite)', () => {
        const s = { recallMethod: 'hybrid_llm' };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('rag');
        expect(s.ragUseRerank).toBe(false);
        expect(s.ragUseQueryRewrite).toBe(false);
    });

    test('llm passes through unchanged', () => {
        const s = { recallMethod: 'llm' };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('llm');
    });

    test('rag passes through unchanged', () => {
        const s = { recallMethod: 'rag', ragUseRerank: true };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('rag');
        expect(s.ragUseRerank).toBe(true);
    });

    test('unknown / blank → llm fallback', () => {
        for (const value of ['', 'something_else', undefined, null]) {
            const s = { recallMethod: value };
            normalizeLegacyRecallSettings(s);
            expect(s.recallMethod).toBe('llm');
        }
    });

    test('strips legacy diffusion fields and the unused enableRerank stub', () => {
        const s = {
            recallMethod: 'hybrid',
            diffusionSteps: 2,
            diffusionDecay: 0.6,
            diffusionTopK: 100,
            diffusionTeleportAlpha: 0.05,
            enableRerank: true,
        };
        normalizeLegacyRecallSettings(s);
        expect(s).not.toHaveProperty('diffusionSteps');
        expect(s).not.toHaveProperty('diffusionDecay');
        expect(s).not.toHaveProperty('diffusionTopK');
        expect(s).not.toHaveProperty('diffusionTeleportAlpha');
        expect(s).not.toHaveProperty('enableRerank');
    });

    test('strips legacy mainInjectionAssistantTurnsWindow and recentRawTurns', () => {
        const s = {
            recallMethod: 'llm',
            mainInjectionAssistantTurnsWindow: 7,
            recentRawTurns: 2,
        };
        normalizeLegacyRecallSettings(s);
        expect(s).not.toHaveProperty('mainInjectionAssistantTurnsWindow');
        expect(s).not.toHaveProperty('recentRawTurns');
    });

    test('coerces rag field types', () => {
        const s = {
            recallMethod: 'rag',
            ragUseRerank: 1,
            ragUseQueryRewrite: 0,
            ragRewriteApiPresetName: 42,
            ragRewriteLlmPresetName: undefined,
        };
        normalizeLegacyRecallSettings(s);
        expect(s.ragUseRerank).toBe(true);
        expect(s.ragUseQueryRewrite).toBe(false);
        expect(typeof s.ragRewriteApiPresetName).toBe('string');
        expect(typeof s.ragRewriteLlmPresetName).toBe('string');
    });

    test('preserves a hybrid_rerank user who already had ragUseQueryRewrite=true', () => {
        const s = { recallMethod: 'hybrid_rerank', ragUseQueryRewrite: true };
        normalizeLegacyRecallSettings(s);
        expect(s.recallMethod).toBe('rag');
        expect(s.ragUseRerank).toBe(true);
        expect(s.ragUseQueryRewrite).toBe(true);
    });

    test('returns the same object reference (mutation, not clone)', () => {
        const s = { recallMethod: 'hybrid' };
        const out = normalizeLegacyRecallSettings(s);
        expect(out).toBe(s);
    });

    test('null / non-object input returns the input as-is', () => {
        expect(normalizeLegacyRecallSettings(null)).toBe(null);
        expect(normalizeLegacyRecallSettings(undefined)).toBe(undefined);
        expect(normalizeLegacyRecallSettings(42)).toBe(42);
    });
});
