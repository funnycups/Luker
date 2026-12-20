// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { hoistToolMediaToUserMessages } from '../src/luker-dispatch/providers/chat-completions/tool-media.js';

describe('hoistToolMediaToUserMessages', () => {
    test('moves image parts into one user message after the tool run', () => {
        const messages = [
            { role: 'user', content: 'do two things' },
            { role: 'assistant', content: '', tool_calls: [] },
            {
                role: 'tool',
                tool_call_id: 'call_1',
                content: [
                    { type: 'text', text: 'first' },
                    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                ],
            },
            {
                role: 'tool',
                tool_call_id: 'call_2',
                content: [
                    { type: 'text', text: 'second' },
                    { type: 'image', data: 'BBBB', mimeType: 'image/jpeg' },
                ],
            },
        ];

        const result = hoistToolMediaToUserMessages(messages);

        expect(result).toHaveLength(5);
        expect(result[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'first' });
        expect(result[3]).toEqual({ role: 'tool', tool_call_id: 'call_2', content: 'second' });
        expect(result[4]).toEqual({
            role: 'user',
            content: [
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
                { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
            ],
        });
    });

    test('keeps parallel tool runs contiguous when an image tool is followed by text-only or string tool results', () => {
        const messages = [
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
            {
                role: 'tool',
                tool_call_id: 'c1',
                content: [
                    { type: 'text', text: 'screenshot' },
                    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                ],
            },
            {
                role: 'tool',
                tool_call_id: 'c2',
                content: [{ type: 'text', text: 'text-only array' }],
            },
            {
                role: 'tool',
                tool_call_id: 'c3',
                content: '{"ok":true}',
            },
        ];

        const result = hoistToolMediaToUserMessages(messages);

        expect(result.map(m => m.role)).toEqual(['assistant', 'tool', 'tool', 'tool', 'user']);
        expect(result[1]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'screenshot' });
        expect(result[2]).toEqual({ role: 'tool', tool_call_id: 'c2', content: 'text-only array' });
        expect(result[3]).toEqual({ role: 'tool', tool_call_id: 'c3', content: '{"ok":true}' });
        expect(result[4]).toEqual({
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
        });
    });

    test('flattens text-only tool content arrays to a string', () => {
        const messages = [
            {
                role: 'tool',
                tool_call_id: 'call_1',
                content: [
                    { type: 'text', text: 'first' },
                    { type: 'text', text: 'second' },
                ],
            },
        ];

        expect(hoistToolMediaToUserMessages(messages)).toEqual([
            { role: 'tool', tool_call_id: 'call_1', content: 'first\n\nsecond' },
        ]);
    });

    test('rejects unsupported tool content part types and invalid image parts', () => {
        expect(() => hoistToolMediaToUserMessages([
            { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'video', data: 'AAAA', mimeType: 'video/mp4' }] },
        ])).toThrow('Unsupported tool message content part type: video');

        expect(() => hoistToolMediaToUserMessages([
            { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'image', data: '', mimeType: 'image/png' }] },
        ])).toThrow('Invalid tool image content part');
    });

    test('leaves string tool content untouched and adds no user message without tool media', () => {
        const messages = [
            { role: 'user', content: 'hi' },
            { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
        ];
        expect(hoistToolMediaToUserMessages(messages)).toEqual(messages);
    });
});
