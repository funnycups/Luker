// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import {
    isToolResult,
    normalizeToolResultContent,
    prepareContentForTokenCount,
    redactToolResultImagesForDisplay,
    toolResult,
} from '../public/scripts/lib/tool-result.js';

describe('toolResult', () => {
    test('wraps text and image content parts', () => {
        const result = toolResult([
            { type: 'text', text: 'screenshot' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ]);

        expect(isToolResult(result)).toBe(true);
        expect(result.parts).toEqual([
            { type: 'text', text: 'screenshot' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ]);
    });

    test('rejects empty parts', () => {
        expect(() => toolResult([])).toThrow('non-empty array');
    });

    test('rejects unsupported part types', () => {
        expect(() => toolResult([{ type: 'video', data: 'AAAA' }])).toThrow('unsupported part type');
    });

    test('rejects image parts without data or image/* mimeType', () => {
        expect(() => toolResult([{ type: 'image', data: '', mimeType: 'image/png' }])).toThrow('image part at index 0 requires');
        expect(() => toolResult([{ type: 'image', data: 'AAAA' }])).toThrow('image part at index 0 requires');
        expect(() => toolResult([{ type: 'image', data: 'AAAA', mimeType: 'application/pdf' }])).toThrow('image/*');
    });

    test('brand survives a JSON round-trip and rejects corrupted parts', () => {
        const result = JSON.parse(JSON.stringify(toolResult([{ type: 'text', text: 'hi' }])));
        expect(isToolResult(result)).toBe(true);

        const corrupted = { __lukerToolResultParts: true, parts: [{ type: 'image', data: '', mimeType: 'image/png' }] };
        expect(isToolResult(corrupted)).toBe(false);
    });
});

describe('normalizeToolResultContent', () => {
    test('returns content parts for a tool result', () => {
        const parts = [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }];
        expect(normalizeToolResultContent(toolResult(parts))).toEqual(parts);
    });

    test('passes strings through unchanged', () => {
        expect(normalizeToolResultContent('plain result')).toBe('plain result');
    });

    test('stringifies ordinary objects as before', () => {
        expect(normalizeToolResultContent({ ok: true, data: [1, 2] })).toBe(JSON.stringify({ ok: true, data: [1, 2] }, null, 2));
    });

    test('does not treat an ordinary object with a content array as content parts', () => {
        const businessObject = { content: [{ type: 'text', text: 'not a tool result' }], path: 'a.txt' };
        expect(normalizeToolResultContent(businessObject)).toBe(JSON.stringify(businessObject, null, 2));
    });

    test('normalizes nullish results to an empty string', () => {
        expect(normalizeToolResultContent(null)).toBe('');
        expect(normalizeToolResultContent(undefined)).toBe('');
    });

    test('surfaces serialization failures instead of substituting a string', () => {
        const cyclic = {};
        cyclic.self = cyclic;
        expect(() => normalizeToolResultContent(cyclic)).toThrow();
    });
});

describe('redactToolResultImagesForDisplay & prepareContentForTokenCount', () => {
    test('redacts image base64 while keeping text and mimeType', () => {
        const result = toolResult([
            { type: 'text', text: 'done' },
            { type: 'image', data: 'VERYLONGBASE64', mimeType: 'image/webp' },
        ]);
        expect(redactToolResultImagesForDisplay(result)).toEqual([
            { type: 'text', text: 'done' },
            { type: 'image', mimeType: 'image/webp', data: '[base64 omitted]' },
        ]);
    });

    test('extracts tokenizer-safe text and counts inline images without forwarding base64', () => {
        const parts = [
            { type: 'text', text: 'captured' },
            { type: 'image', data: 'VERYLONGBASE64', mimeType: 'image/png' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
        ];
        expect(prepareContentForTokenCount(parts)).toEqual({
            content: 'captured',
            imageCount: 2,
        });
        expect(prepareContentForTokenCount('plain text')).toEqual({
            content: 'plain text',
            imageCount: 0,
        });
    });
});
