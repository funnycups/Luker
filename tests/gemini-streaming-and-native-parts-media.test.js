// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { createGeminiStreamParser } from '../public/scripts/lib/protocol-parser/parsers/gemini.js';
import {
    compactNativePartsWithSavedImages,
    hasNativePartsInlineImage,
    matchesNativePartsImageRef,
} from '../public/scripts/lib/native-parts-media.js';
import { convertGooglePrompt } from '../src/prompt-converters.js';

describe('Task A4: Gemini streaming usageDelta and disk-backed native_parts inlineDataRef', () => {
    test('Gemini stream parser reports usageDelta without setting hasMetadataUpdate on usage-only text frames', () => {
        const parser = createGeminiStreamParser();
        let metadataUpdateCount = 0;

        for (let i = 0; i < 20; i += 1) {
            const delta = parser.feedFrame(JSON.stringify({
                candidates: [{ content: { role: 'model', parts: [{ text: `chunk-${i} ` }] } }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: i + 1, totalTokenCount: 100 + i + 1 },
            }));
            expect(delta.textDelta).toBe(`chunk-${i} `);
            expect(delta.hasMetadataUpdate).toBe(false);
            expect(delta.usageDelta).toEqual(expect.objectContaining({
                prompt_tokens: 100,
                completion_tokens: i + 1,
                total_tokens: 100 + i + 1,
            }));
            if (delta.hasMetadataUpdate) metadataUpdateCount += 1;
        }

        const terminal = parser.feedFrame(JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
        }));
        expect(terminal.hasMetadataUpdate).toBe(true);
        expect(metadataUpdateCount).toBe(0);

        const turn = parser.finish();
        expect(turn.finishReason).toBe('stop');
        expect(turn.usage.completion_tokens).toBe(25);
        expect(turn.text).toContain('chunk-0 ');
        expect(turn.text).toContain('done');
    });

    test('compactNativePartsWithSavedImages replaces saved non-thought inlineData with inlineDataRef while preserving signatures and thoughts', () => {
        const rawB64 = Buffer.from('fake-png-bytes').toString('base64');
        const thoughtB64 = Buffer.from('thought-image').toString('base64');
        const original = [
            { thought: true, text: 'planning', thoughtSignature: 'sig-thought' },
            { thought: true, inlineData: { mimeType: 'image/png', data: thoughtB64 } },
            { text: 'Here is your image:' },
            { inlineData: { mimeType: 'image/png', data: rawB64 }, thoughtSignature: 'sig-img-1' },
        ];

        const compacted = compactNativePartsWithSavedImages(original, [
            { mimeType: 'image/png', data: rawB64, url: '/user/images/Alice/inline_image_1.png' },
        ]);

        expect(compacted).toEqual([
            { thought: true, text: 'planning', thoughtSignature: 'sig-thought' },
            { thought: true, inlineData: { mimeType: 'image/png', data: thoughtB64 } },
            { text: 'Here is your image:' },
            {
                inlineDataRef: { mimeType: 'image/png', url: '/user/images/Alice/inline_image_1.png' },
                thoughtSignature: 'sig-img-1',
            },
        ]);
        expect(compacted[3].inlineData).toBeUndefined();
        expect(hasNativePartsInlineImage(compacted)).toBe(true);
        expect(matchesNativePartsImageRef(compacted, { url: 'user/images/Alice/inline_image_1.png' })).toBe(true);
        expect(matchesNativePartsImageRef(compacted, { url: '/user/images/Alice/other.png' })).toBe(false);
    });

    test('convertGooglePrompt hydrates inlineDataRef from message content lossless image_url preserving thoughtSignature', () => {
        const pngB64 = Buffer.from('lossless-png-payload').toString('base64');
        const messages = [
            { role: 'user', content: 'Draw a lantern' },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'Here is your lantern.' },
                    { type: 'image_url', image_url: { url: `data:image/png;base64,${pngB64}` } },
                ],
                native_parts: [
                    { thought: true, text: 'sketching', thoughtSignature: 'sig-t' },
                    { text: 'Here is your lantern.' },
                    {
                        inlineDataRef: { mimeType: 'image/png', url: '/user/images/Alice/lantern.png' },
                        thoughtSignature: 'sig-img',
                    },
                ],
            },
            { role: 'user', content: 'Make it warmer' },
        ];

        const converted = convertGooglePrompt(messages, 'gemini-2.5-flash-image', false, {});
        const modelTurn = converted.contents[1];
        expect(modelTurn.role).toBe('model');
        expect(modelTurn.parts).toEqual([
            { thought: true, text: 'sketching', thoughtSignature: 'sig-t' },
            { text: 'Here is your lantern.' },
            {
                inlineData: { mimeType: 'image/png', data: pngB64 },
                thoughtSignature: 'sig-img',
            },
        ]);
        expect(modelTurn.parts[2].inlineDataRef).toBeUndefined();
    });

    test('convertGooglePrompt falls back when inlineDataRef image was removed from message content', () => {
        const messages = [
            { role: 'user', content: 'Draw a lantern' },
            {
                role: 'assistant',
                content: 'Here is your lantern.',
                native_parts: [
                    { text: 'Here is your lantern.' },
                    {
                        inlineDataRef: { mimeType: 'image/png', url: '/user/images/Alice/lantern.png' },
                        thoughtSignature: 'sig-img',
                    },
                ],
            },
            { role: 'user', content: 'Next' },
        ];

        const converted = convertGooglePrompt(messages, 'gemini-2.5-flash-image', false, {});
        const modelTurn = converted.contents[1];
        expect(modelTurn.parts).toEqual([{ text: 'Here is your lantern.' }]);
    });
});
