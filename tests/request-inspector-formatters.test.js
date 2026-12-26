// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import {
    imageFromPart,
    responsePartToImage,
    extractMessageImages,
    describeImagePart,
    imageToHtml,
    elideBase64Json,
} from '../public/scripts/request-inspector-images.js';
import {
    extractMessageReasoning,
    renderReasoningItem,
} from '../public/scripts/request-inspector-reasoning.js';
import {
    normalizeWireTools,
    describeToolChoice,
    buildToolParamRows,
    countToolParams,
} from '../public/scripts/lib/request-inspector-tools.js';

const B64 = 'A'.repeat(64);
const t = (parts, ...values) => parts.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');

describe('request-inspector-images', () => {
    describe('imageFromPart across provider dialects', () => {
        test('OpenAI image_url with data URL', () => {
            const part = { type: 'image_url', image_url: { url: `data:image/png;base64,${B64}` } };
            const image = imageFromPart(part);
            expect(image.src).toBe(`data:image/png;base64,${B64}`);
            expect(image.mime).toBe('image/png');
            expect(image.sizeBytes).toBe(48);
        });

        test('OpenAI image_url with remote URL', () => {
            const part = { type: 'image_url', image_url: { url: 'https://cdn.example.test/cat.png' } };
            const image = imageFromPart(part);
            expect(image.src).toBe('https://cdn.example.test/cat.png');
            expect(image.sizeBytes).toBeNull();
        });

        test('OpenAI Responses input_image with string data URL', () => {
            const part = { type: 'input_image', image_url: `data:image/jpeg;base64,${B64}` };
            const image = imageFromPart(part);
            expect(image.mime).toBe('image/jpeg');
            expect(image.src).toBe(`data:image/jpeg;base64,${B64}`);
        });

        test('Claude image with base64 and url sources', () => {
            const b64Part = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: B64 } };
            expect(imageFromPart(b64Part)).toMatchObject({ src: `data:image/webp;base64,${B64}`, mime: 'image/webp' });
            const urlPart = { type: 'image', source: { type: 'url', url: 'https://example.test/img.png' } };
            expect(imageFromPart(urlPart).src).toBe('https://example.test/img.png');
        });

        test('Gemini inlineData and fileData', () => {
            expect(imageFromPart({ inlineData: { mimeType: 'image/png', data: B64 } })).toMatchObject({
                src: `data:image/png;base64,${B64}`,
                mime: 'image/png',
                sizeBytes: 48,
            });
            expect(imageFromPart({ fileData: { fileUri: 'https://generativelanguage.example.test/files/abc', mimeType: 'image/png' } })).toMatchObject({
                src: 'https://generativelanguage.example.test/files/abc',
                mime: 'image/png',
                sizeBytes: null,
            });
        });

        test('internal canonical image part and non-image parts', () => {
            expect(imageFromPart({ type: 'image', data: B64, mimeType: 'image/png' })).toMatchObject({
                src: `data:image/png;base64,${B64}`,
                mime: 'image/png',
                sizeBytes: 48,
            });
            expect(imageFromPart({ type: 'text', text: 'hello' })).toBeNull();
            expect(imageFromPart('plain string')).toBeNull();
            expect(imageFromPart(null)).toBeNull();
            expect(imageFromPart({ type: 'tool_use', name: 'x' })).toBeNull();
        });
    });

    describe('responsePartToImage and extractMessageImages', () => {
        test('server-normalized image part becomes a data URL', () => {
            expect(responsePartToImage({ type: 'image', mime: 'image/png', data: B64 })).toMatchObject({
                src: `data:image/png;base64,${B64}`,
                sizeBytes: 48,
            });
            expect(responsePartToImage({ type: 'text', text: 'hi' })).toBeNull();
            expect(responsePartToImage(null)).toBeNull();
        });

        test('collects images in order and recurses into tool_result and Gemini functionResponse parts', () => {
            const content = [
                { type: 'text', text: 'look' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${B64}` } },
                { inlineData: { mimeType: 'image/jpeg', data: B64 } },
                { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image_url', image_url: { url: `data:image/gif;base64,${B64}` } }] },
                { functionResponse: { name: 'capture', response: { name: 'capture', content: 'captured' }, parts: [{ inlineData: { mimeType: 'image/webp', data: B64 } }] } },
            ];
            expect(extractMessageImages(content).map(i => i.mime)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
            expect(extractMessageImages('text only')).toEqual([]);
            expect(extractMessageImages(null)).toEqual([]);
        });
    });

    describe('describeImagePart, imageToHtml, and elideBase64Json', () => {
        test('describes inline images and truncates remote URLs', () => {
            expect(describeImagePart({ type: 'image_url', image_url: { url: `data:image/png;base64,${B64}` } })).toBe('[image: image/png, 48B]');
            const url = `https://example.test/${'a'.repeat(120)}.png`;
            const desc = describeImagePart({ type: 'image_url', image_url: { url } });
            expect(desc).toContain('[image: https://example.test/');
            expect(desc.endsWith('\u2026]')).toBe(true);
            expect(desc).not.toContain('.png');
            expect(describeImagePart({ type: 'text', text: 'hi' })).toBe('');
        });

        test('renders escaped img markup and returns empty string for missing src', () => {
            const html = imageToHtml({ src: `data:image/png;base64,${B64}`, mime: 'image/png', sizeBytes: 48 });
            expect(html).toContain('class="ri-img"');
            expect(html).toContain('loading="lazy"');
            expect(html).toContain('title="image/png, 48B"');
            const escaped = imageToHtml({ src: 'https://example.test/a"?<b>', mime: '', sizeBytes: null });
            expect(escaped).not.toContain('<b>');
            expect(imageToHtml(null)).toBe('');
            expect(imageToHtml({ src: '' })).toBe('');
        });

        test('elides long data URLs and base64 payloads while preserving text and non-base64 strings', () => {
            const payload = 'A'.repeat(5000);
            expect(elideBase64Json({ url: `data:image/png;base64,${payload}` })).toContain('[elided image: image/png, 3.7KB]');

            const big = 'D'.repeat(8192);
            const json = elideBase64Json({
                contents: [{ role: 'user', parts: [{ text: 'describe this' }, { inlineData: { mimeType: 'image/png', data: big } }] }],
                generationConfig: { temperature: 0.7 },
                token: `jwt-${'c'.repeat(5000)}`,
            });
            expect(json).toContain('describe this');
            expect(json).toContain('[elided base64, 6.0KB]');
            expect(json).not.toContain(big);
            expect(json).toContain('"temperature": 0.7');
            expect(json).toContain('jwt-cccc');
        });
    });
});

describe('request-inspector-reasoning', () => {
    test('suppresses duplicate plain reasoning when reasoning_details carries identical text', () => {
        expect(extractMessageReasoning({
            reasoning: 'dup',
            reasoning_details: [{ type: 'reasoning.text', text: 'du' }, { type: 'reasoning.text', text: 'p' }],
        })).toEqual([{
            kind: 'details',
            details: [{ type: 'reasoning.text', text: 'du' }, { type: 'reasoning.text', text: 'p' }],
            source: 'reasoning_details',
        }]);

        expect(extractMessageReasoning({
            reasoning: 'other',
            reasoning_details: [{ type: 'reasoning.text', text: 'dup' }],
        })).toEqual([
            { kind: 'text', text: 'other', source: 'reasoning' },
            { kind: 'details', details: [{ type: 'reasoning.text', text: 'dup' }], source: 'reasoning_details' },
        ]);

        expect(extractMessageReasoning({
            reasoning_content: 'plain',
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rs_1', data: 'blob' }],
        })).toEqual([
            { kind: 'text', text: 'plain', source: 'reasoning_content' },
            { kind: 'details', details: [{ type: 'reasoning.encrypted', id: 'rs_1', data: 'blob' }], source: 'reasoning_details' },
        ]);

        expect(extractMessageReasoning({ reasoning: 'solo' })).toEqual([
            { kind: 'text', text: 'solo', source: 'reasoning' },
        ]);
    });

    test('renders text, summary, signature, encrypted id/blob, and escapes HTML', () => {
        const item = (details) => ({ kind: 'details', details, source: 'reasoning_details' });

        const textHtml = renderReasoningItem(item([{ type: 'reasoning.text', text: 'Let me think.', format: 'anthropic-claude-v1', index: 0, signature: 'sig-abc' }]), '', t);
        expect(textHtml).toContain('Let me think.');
        expect(textHtml).toContain('ri-reasoning-body');
        expect(textHtml).toContain('anthropic-claude-v1');
        expect(textHtml).toContain('sig-abc');
        expect(textHtml).toContain('ri-reasoning-sig-row');

        expect(renderReasoningItem(item([{ type: 'reasoning.summary', summary: 'condensed thought', format: 'openai-responses-v1' }]), '', t)).toContain('condensed thought');

        const encHtml = renderReasoningItem(item([{ type: 'reasoning.encrypted', id: 'rs_1', data: 'gAAAA-blob' }]), '', t);
        expect(encHtml).toContain('gAAAA-blob');
        expect(encHtml).toContain('rs_1');

        const escaped = renderReasoningItem(item([{ type: 'reasoning.text', text: '<b>&"x"' }]), '', t);
        expect(escaped).toContain('&lt;b&gt;&amp;');
        expect(escaped).not.toContain('<b>');
    });
});

describe('request-inspector-tools', () => {
    test('normalizes OpenAI, Claude, Gemini, Responses, and legacy functions[] wire dialects', () => {
        expect(normalizeWireTools({
            tools: [{ type: 'function', function: { name: 'get_weather', description: 'Get the weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
        })).toEqual({
            tools: [{ name: 'get_weather', description: 'Get the weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
            toolChoice: null,
        });

        expect(normalizeWireTools({
            tools: [{ name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
        }).tools[0].parameters.required).toEqual(['path']);

        expect(normalizeWireTools({
            tools: [
                { functionDeclarations: [{ name: 'lookup', description: 'Look up', parameters: { type: 'OBJECT', properties: { q: { type: 'STRING' } } } }, { name: 'bare' }] },
                { googleSearch: {} },
            ],
        }).tools.map(x => x.name)).toEqual(['lookup', 'bare', 'googleSearch']);

        expect(normalizeWireTools({
            tools: [{ type: 'function', name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
        }).tools[0].name).toBe('web_search');

        expect(normalizeWireTools({
            functions: [{ name: 'legacy', description: 'Old style', parameters: { type: 'object', properties: { a: { type: 'string' } } } }],
        }).tools[0].name).toBe('legacy');

        expect(normalizeWireTools({ messages: [] })).toEqual({ tools: [], toolChoice: null });
        expect(normalizeWireTools(null)).toEqual({ tools: [], toolChoice: null });
        expect(normalizeWireTools({ tools: [], tool_choice: 'auto' }).toolChoice).toBe('auto');
        expect(normalizeWireTools({ tools: [], toolChoice: 'none' }).toolChoice).toBe('none');
    });

    test('describeToolChoice formats string, OpenAI, Claude, and null forms', () => {
        expect(describeToolChoice('auto')).toBe('auto');
        expect(describeToolChoice('required')).toBe('required');
        expect(describeToolChoice({ type: 'function', function: { name: 'get_weather' } })).toBe('function: get_weather');
        expect(describeToolChoice({ type: 'auto' })).toBe('auto');
        expect(describeToolChoice({ type: 'any' })).toBe('any');
        expect(describeToolChoice({ type: 'tool', name: 'read_file' })).toBe('tool: read_file');
        expect(describeToolChoice(null)).toBeNull();
        expect(describeToolChoice(undefined)).toBeNull();
    });

    test('buildToolParamRows and countToolParams flatten nested objects, arrays, and uppercase types', () => {
        expect(buildToolParamRows({
            type: 'object',
            properties: {
                path: { type: 'string', description: 'File path' },
                opts: { type: 'object', properties: { deep: { type: 'integer', description: 'Deep' } } },
                items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
            },
            required: ['path'],
        })).toEqual([
            { name: 'path', type: 'string', required: true, description: 'File path', depth: 0 },
            { name: 'opts', type: 'object', required: false, description: '', depth: 0 },
            { name: 'deep', type: 'integer', required: false, description: 'Deep', depth: 1 },
            { name: 'items', type: 'array', required: false, description: '', depth: 0 },
            { name: 'id', type: 'string', required: false, description: '', depth: 1 },
        ]);

        expect(buildToolParamRows({
            type: 'OBJECT',
            properties: { q: { type: 'STRING' }, mode: { type: ['string', 'null'] }, list: { type: 'ARRAY', items: { type: 'STRING' } } },
        }).map(r => r.type)).toEqual(['string', 'string | null', 'array']);

        expect(buildToolParamRows(null)).toEqual([]);
        expect(buildToolParamRows({})).toEqual([]);
        expect(countToolParams({ type: 'object', properties: { a: {}, b: {}, c: {} } })).toBe(3);
        expect(countToolParams(null)).toBe(0);
    });
});
