// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import {
    joinReasoningDetailsText,
    mergeReasoningDetails,
    pushReasoningDetails,
} from '../public/scripts/lib/reasoning-details.js';
import { findStreamingReasoningPrefixEnd } from '../public/scripts/lib/reasoning-parse-helpers.js';

describe('mergeReasoningDetails: consecutive-run merging', () => {
    test('consecutive reasoning.text fragments concatenate text and fill metadata once', () => {
        const accumulated = [];
        mergeReasoningDetails(accumulated, [{ type: 'reasoning.text', text: 'Let', index: 0 }]);
        mergeReasoningDetails(accumulated, [{ type: 'reasoning.text', text: ' me', signature: 'sig-1', format: 'anthropic-claude-v1', index: 0 }]);
        mergeReasoningDetails(accumulated, [{ type: 'reasoning.text', text: ' think.', index: 0 }]);
        expect(accumulated).toEqual([
            { type: 'reasoning.text', text: 'Let me think.', signature: 'sig-1', format: 'anthropic-claude-v1', index: 0 },
        ]);
    });

    test('consecutive reasoning.summary fragments concatenate summary', () => {
        const accumulated = [];
        mergeReasoningDetails(accumulated, [{ type: 'reasoning.summary', summary: 'a', format: 'openai-responses-v1', index: 0 }]);
        mergeReasoningDetails(accumulated, [{ type: 'reasoning.summary', summary: 'b', index: 0 }]);
        expect(accumulated).toEqual([
            { type: 'reasoning.summary', summary: 'ab', format: 'openai-responses-v1', index: 0 },
        ]);
    });

    test('runs of the same type stay separate when interrupted by another type', () => {
        const accumulated = [];
        mergeReasoningDetails(accumulated, [
            { type: 'reasoning.text', text: 'a' },
            { type: 'reasoning.text', text: 'b' },
            { type: 'reasoning.encrypted', id: 'rs_1', data: 'blob' },
            { type: 'reasoning.text', text: 'c' },
        ]);
        expect(accumulated).toEqual([
            { type: 'reasoning.text', text: 'ab' },
            { type: 'reasoning.encrypted', id: 'rs_1', data: 'blob' },
            { type: 'reasoning.text', text: 'c' },
        ]);
    });

    test('consecutive encrypted entries are pushed as-is, never merged', () => {
        const accumulated = [];
        mergeReasoningDetails(accumulated, [
            { type: 'reasoning.encrypted', id: 'rs_1', data: 'blob-1' },
            { type: 'reasoning.encrypted', id: 'rs_2', data: 'blob-2' },
        ]);
        expect(accumulated).toEqual([
            { type: 'reasoning.encrypted', id: 'rs_1', data: 'blob-1' },
            { type: 'reasoning.encrypted', id: 'rs_2', data: 'blob-2' },
        ]);
    });
});

describe('joinReasoningDetailsText', () => {
    test('concatenates text and summary entries in order, ignoring encrypted entries', () => {
        expect(joinReasoningDetailsText([
            { type: 'reasoning.text', text: 'a' },
            { type: 'reasoning.encrypted', id: 'rs_1', data: 'blob' },
            { type: 'reasoning.summary', summary: 'b' },
            { type: 'reasoning.text', text: 'c' },
        ])).toBe('abc');
    });

    test('returns empty string for missing or empty input', () => {
        expect(joinReasoningDetailsText(null)).toBe('');
        expect(joinReasoningDetailsText([])).toBe('');
    });
});

describe('pushReasoningDetails', () => {
    test('accumulates reasoning_details with positional index backfill and extracts toolSignatures', () => {
        const state = { reasoningDetails: [], toolSignatures: {} };
        pushReasoningDetails(state, [
            { type: 'reasoning.text', text: 'Step 1' },
            { type: 'reasoning.text', text: ' -> Step 2' },
            { type: 'reasoning.encrypted', id: 'tool_abc', data: 'enc-sig' },
        ]);
        expect(state.reasoningDetails).toEqual([
            { type: 'reasoning.text', text: 'Step 1 -> Step 2', index: 0, signature: undefined, format: undefined },
            { type: 'reasoning.encrypted', id: 'tool_abc', data: 'enc-sig', index: 1 },
        ]);
        expect(state.toolSignatures).toEqual({ tool_abc: 'enc-sig' });
    });
});

describe('findStreamingReasoningPrefixEnd', () => {
    test('matches exact prefix and tolerates leading whitespace case-insensitively', () => {
        expect(findStreamingReasoningPrefixEnd('<think>hello</think>', '<think>')).toBe(7);
        expect(findStreamingReasoningPrefixEnd('\n\n  <THINK>hello</THINK>', '<think>')).toBe(11);
        expect(findStreamingReasoningPrefixEnd('  \t<thought>plan', '<thought>')).toBe(12);
    });

    test('matches whitespace-prefixed tags non-greedily from the earliest valid position', () => {
        expect(findStreamingReasoningPrefixEnd('\n<think>hello', '\n<think>')).toBe(8);
        expect(findStreamingReasoningPrefixEnd('  \n<think>hello', '\n<think>')).toBe(10);
    });

    test('returns -1 when non-whitespace text precedes the tag or inputs are empty', () => {
        expect(findStreamingReasoningPrefixEnd('Hello <think>world</think>', '<think>')).toBe(-1);
        expect(findStreamingReasoningPrefixEnd('   \n\t  ', '<think>')).toBe(-1);
        expect(findStreamingReasoningPrefixEnd('', '<think>')).toBe(-1);
        expect(findStreamingReasoningPrefixEnd('<think>hi', '')).toBe(-1);
    });
});
