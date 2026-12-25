// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

import {
    normalizeChatAttachments,
    normalizeImageAttachments,
    isNativeDocumentAttachment,
    collectAttachmentsFromRecords,
    extractTextContent,
    buildAttachmentSummaryLabel,
    collectAttachmentPathsFromRecords,
    loadManagedImageDataUrl,
    hydrateMessagesForLlm,
    mergeMultimodalContent,
} from '../../public/scripts/lib/multimodal-messages.js';
import { applyMacroSubstitution } from '../../public/scripts/generate-task.js';
import {
    convertClaudeMessages,
    convertGooglePrompt,
    embedOpenRouterMedia,
} from '../../src/prompt-converters.js';

describe('lib/multimodal-messages', () => {
    test('normalizes, deduplicates, and extracts attachment paths cleanly', () => {
        const list = normalizeImageAttachments([
            '  /user/images/_ai_attachments/a.png  ',
            { path: '/user/images/_ai_attachments/a.png', name: 'first.png', mime: 'image/png' },
            { path: '/user/images/_ai_attachments/b.webp', name: 'second.webp', mime: 'image/webp' },
            { path: '   ', name: 'empty' },
            null,
        ]);
        expect(list).toEqual([
            { path: '/user/images/_ai_attachments/a.png', name: 'first.png', mime: 'image/png' },
            { path: '/user/images/_ai_attachments/b.webp', name: 'second.webp', mime: 'image/webp' },
        ]);

        expect(collectAttachmentPathsFromRecords([
            { role: 'user', attachments: list },
            { role: 'assistant', text: 'ok' },
            { role: 'user', attachments: [{ path: '/user/images/_ai_attachments/b.webp' }, { path: '/user/images/_references/c.png' }] },
        ], { filter: p => p.includes('/_ai_attachments/') })).toEqual([
            '/user/images/_ai_attachments/a.png',
            '/user/images/_ai_attachments/b.webp',
        ]);
    });

    test('extractTextContent and buildAttachmentSummaryLabel handle string and array content', () => {
        expect(extractTextContent('hello')).toBe('hello');
        expect(extractTextContent([
            { type: 'text', text: 'line 1' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            { type: 'text', text: 'line 2' },
        ])).toBe('line 1\nline 2');

        expect(buildAttachmentSummaryLabel('  hello  ', [{ path: '/user/images/_ai_attachments/a.png' }], '[图片]')).toBe('hello');
        expect(buildAttachmentSummaryLabel('', [{ path: '/user/images/_ai_attachments/a.png' }], '[图片]')).toBe('[图片]');
        expect(buildAttachmentSummaryLabel('', [
            { path: '/user/images/_ai_attachments/a.png' },
            { path: '/user/images/_ai_attachments/b.png' },
        ], '[图片]')).toBe('[图片] (2)');
    });

    test('loadManagedImageDataUrl preserves exact raw bytes losslessly and caches per map', async () => {
        const rawBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 10, 20, 30, 40]);
        const fetchFn = jest.fn(async () => ({
            ok: true,
            status: 200,
            blob: async () => new Blob([rawBytes], { type: 'image/png' }),
        }));
        const cache = new Map();
        const url1 = await loadManagedImageDataUrl('/user/images/_ai_attachments/x.png', {
            context: { getRequestHeaders: () => ({ 'X-Test': '1' }) },
            cache,
            fetchFn,
        });
        const url2 = await loadManagedImageDataUrl('/user/images/_ai_attachments/x.png', {
            context: { getRequestHeaders: () => ({ 'X-Test': '1' }) },
            cache,
            fetchFn,
        });
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(url1).toBe(url2);
        const expectedB64 = Buffer.from(rawBytes).toString('base64');
        expect(url1).toBe(`data:image/png;base64,${expectedB64}`);
    });

    test('hydrateMessagesForLlm expands all historical turns without mutating source messages and supports path annotations', async () => {
        const messages = [
            { role: 'system', content: 'sys' },
            {
                role: 'user',
                content: 'turn 1',
                attachments: [{ path: '/user/images/_ai_attachments/first.png', name: 'first.png' }],
            },
            { role: 'assistant', content: 'reply 1' },
            {
                role: 'user',
                content: '',
                attachments: [{ path: '/user/images/_ai_attachments/second.webp' }],
            },
        ];
        const loader = jest.fn(async (p) => `data:image/png;base64,${Buffer.from(p).toString('base64')}`);

        const hydrated = await hydrateMessagesForLlm(messages, {
            loadDataUrl: loader,
            includePathAnnotations: true,
        });

        // Source messages remain lightweight and unmodified
        expect(messages[1].content).toBe('turn 1');
        expect(messages[1].attachments).toHaveLength(1);
        expect(messages[3].content).toBe('');

        // Hydrated messages carry image_url for BOTH historical turn 1 and current turn 2
        expect(hydrated[1]).toEqual({
            role: 'user',
            content: [
                { type: 'text', text: 'turn 1\n\n[Attached image #1: /user/images/_ai_attachments/first.png]' },
                { type: 'image_url', image_url: { url: loader.mock.results[0].value ? await loader.mock.results[0].value : '' } },
            ],
        });
        expect('attachments' in hydrated[1]).toBe(false);
        expect(hydrated[3].content).toEqual([
            { type: 'text', text: '[Attached image #1: /user/images/_ai_attachments/second.webp]' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('/user/images/_ai_attachments/second.webp').toString('base64')}` } },
        ]);
    });

    test('applyMacroSubstitution substitutes text parts inside multimodal content arrays while leaving image_url intact', () => {
        const input = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Hello {{user}}' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,{{user}}' } },
                ],
            },
        ];
        const out = applyMacroSubstitution(input, text => text.replaceAll('{{user}}', 'Alice'));
        expect(out[0].content).toEqual([
            { type: 'text', text: 'Hello Alice' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,{{user}}' } },
        ]);
    });

    test('mergeMultimodalContent merges strings and multimodal arrays without producing [object Object]', () => {
        const img1 = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } };
        const img2 = { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } };

        expect(mergeMultimodalContent('Rule 1', 'Rule 2', '\n')).toBe('Rule 1\nRule 2');

        expect(mergeMultimodalContent('Rule 1', [{ type: 'text', text: 'Rule 2' }, img1], '\n')).toEqual([
            { type: 'text', text: 'Rule 1\nRule 2' },
            img1,
        ]);

        expect(mergeMultimodalContent([{ type: 'text', text: 'Intro' }, img1], 'Outro', '\n')).toEqual([
            { type: 'text', text: 'Intro' },
            img1,
            { type: 'text', text: 'Outro' },
        ]);

        const combined = mergeMultimodalContent([img1, { type: 'text', text: 'A' }], [{ type: 'text', text: 'B' }, img2], '\n');
        expect(combined).toEqual([
            img1,
            { type: 'text', text: 'A\nB' },
            img2,
        ]);
        expect(JSON.stringify(combined)).not.toContain('[object Object]');
    });

    test('normalizeChatAttachments preserves image/file kinds, sizes, and native document detection', () => {
        const list = normalizeChatAttachments([
            { path: '/user/images/_ai_attachments/a.png', name: 'shot.png', mime: 'image/png' },
            { path: '/user/files/_ai_attachments/b.txt', name: 'logs.txt', mime: 'text/plain', size: 2048 },
            { path: '/user/files/_ai_attachments/c.pdf', name: 'manual.pdf', mime: 'application/pdf', size: 10240, kind: 'file' },
            { path: '/user/files/_ai_attachments/b.txt', name: 'dup.txt' },
        ]);
        expect(list).toEqual([
            { path: '/user/images/_ai_attachments/a.png', name: 'shot.png', mime: 'image/png', kind: 'image' },
            { path: '/user/files/_ai_attachments/b.txt', name: 'logs.txt', mime: 'text/plain', size: 2048, kind: 'file' },
            { path: '/user/files/_ai_attachments/c.pdf', name: 'manual.pdf', mime: 'application/pdf', size: 10240, kind: 'file' },
        ]);
        expect(isNativeDocumentAttachment(list[0])).toBe(false);
        expect(isNativeDocumentAttachment(list[1])).toBe(false);
        expect(isNativeDocumentAttachment(list[2])).toBe(true);
        expect(isNativeDocumentAttachment({ path: '/user/files/_ai_attachments/deck.pptx', name: 'deck.pptx' })).toBe(true);
        expect(isNativeDocumentAttachment({ path: '/user/files/_ai_attachments/sheet.xlsx', name: 'sheet.xlsx' })).toBe(true);

        const collected = collectAttachmentsFromRecords([
            { role: 'user', attachments: [list[0], list[1]] },
            { role: 'user', attachments: [list[1], list[2]] },
        ]);
        expect(collected).toHaveLength(3);

        expect(buildAttachmentSummaryLabel('', [list[1]], '[Image]', '[File]')).toBe('logs.txt');
        expect(buildAttachmentSummaryLabel('', [list[1], list[2]], '[Image]', '[File]')).toBe('[File] (2)');
    });

    test('hydrateMessagesForLlm emits VFS path annotations for files and canonical file parts for native documents when acceptsFiles is true', async () => {
        const loader = jest.fn(async (p) => {
            if (p.endsWith('.pdf')) return `data:application/pdf;base64,${Buffer.from('%PDF-1.7').toString('base64')}`;
            if (p.endsWith('.png')) return `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`;
            throw new Error(`Text files must not be loaded into prompt: ${p}`);
        });

        const messages = [
            {
                role: 'user',
                content: 'Analyze these files',
                attachments: [
                    { path: '/user/files/_ai_attachments/u1.log', name: 'server.log', mime: 'text/plain', size: 2048, kind: 'file' },
                    { path: '/user/files/_ai_attachments/u2.pdf', name: 'report.pdf', mime: 'application/pdf', size: 10240, kind: 'file' },
                    { path: '/user/images/_ai_attachments/i1.png', name: 'screen.png', mime: 'image/png', kind: 'image' },
                ],
            },
        ];

        const vfsMap = new Map([
            ['/user/files/_ai_attachments/u1.log', '/attachments/server.log'],
            ['/user/files/_ai_attachments/u2.pdf', '/attachments/report.pdf'],
            ['/user/images/_ai_attachments/i1.png', '/attachments/screen.png'],
        ]);

        const withFiles = await hydrateMessagesForLlm(messages, {
            loadDataUrl: loader,
            vfsPathByAttachmentPath: vfsMap,
            acceptsImages: true,
            acceptsFiles: true,
        });

        expect(loader).toHaveBeenCalledTimes(2);
        expect(loader).not.toHaveBeenCalledWith('/user/files/_ai_attachments/u1.log', expect.anything());
        expect(withFiles[0].content[0].type).toBe('text');
        expect(withFiles[0].content[0].text).toContain('Analyze these files');
        expect(withFiles[0].content[0].text).toContain('/attachments/server.log');
        expect(withFiles[0].content[0].text).toContain('wb_read or wb_bash');
        expect(withFiles[0].content[0].text).toContain('/attachments/report.pdf');
        expect(withFiles[0].content).toContainEqual({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${Buffer.from('PNG').toString('base64')}` },
        });
        expect(withFiles[0].content).toContainEqual({
            type: 'file',
            file: {
                filename: 'report.pdf',
                file_data: `data:application/pdf;base64,${Buffer.from('%PDF-1.7').toString('base64')}`,
            },
        });

        // When acceptsFiles is false (and acceptsImages is false), only compact annotations remain
        loader.mockClear();
        const textOnly = await hydrateMessagesForLlm(messages, {
            loadDataUrl: loader,
            vfsPathByAttachmentPath: vfsMap,
            acceptsImages: false,
            acceptsFiles: false,
        });
        expect(loader).not.toHaveBeenCalled();
        expect(typeof textOnly[0].content).toBe('string');
        expect(textOnly[0].content).toContain('/attachments/server.log');
        expect(textOnly[0].content).toContain('/attachments/report.pdf');
        expect(textOnly[0].content).toContain('[Image omitted: screen.png]');
    });

    test('hydrated native document file parts convert cleanly through Claude, Gemini, and OpenAI Chat wire converters', async () => {
        const pdfB64 = Buffer.from('%PDF-1.7\nhello').toString('base64');
        const pptxB64 = Buffer.from('PK\x03\x04slide').toString('base64');
        const loader = jest.fn(async (p) => (
            p.endsWith('.pdf')
                ? `data:application/octet-stream;base64,${pdfB64}`
                : `data:application/octet-stream;base64,${pptxB64}`
        ));
        const messages = [{
            role: 'user',
            content: 'Summarize these files.',
            attachments: [
                { path: '/user/files/_ai_attachments/r.pdf', name: 'report.pdf', kind: 'file', size: 1200 },
                { path: '/user/files/_ai_attachments/d.pptx', name: 'deck.pptx', kind: 'file', size: 3400 },
            ],
        }];

        const hydrated = await hydrateMessagesForLlm(messages, {
            loadDataUrl: loader,
            vfsPathByAttachmentPath: new Map([
                ['/user/files/_ai_attachments/r.pdf', '/attachments/report.pdf'],
                ['/user/files/_ai_attachments/d.pptx', '/attachments/deck.pptx'],
            ]),
            acceptsImages: true,
            acceptsFiles: true,
        });

        const claude = convertClaudeMessages(
            structuredClone(hydrated),
            '',
            false,
            false,
            { userName: 'User', charName: 'Assistant', startsWithGroupName: () => false },
        );
        expect(claude.messages[0].content.filter(b => b.type === 'document')).toEqual([
            {
                type: 'document',
                title: 'report.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 },
            },
            {
                type: 'document',
                title: 'deck.pptx',
                source: {
                    type: 'base64',
                    media_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                    data: pptxB64,
                },
            },
        ]);

        const gemini = convertGooglePrompt(
            structuredClone(hydrated),
            'gemini-2.5-pro',
            false,
            { userName: 'User', charName: 'Assistant', startsWithGroupName: () => false },
        );
        const geminiInline = gemini.contents[0].parts.filter(p => p.inlineData).map(p => p.inlineData);
        expect(geminiInline).toEqual([
            { mimeType: 'application/pdf', data: pdfB64 },
            {
                mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                data: pptxB64,
            },
        ]);

        const oai = structuredClone(hydrated);
        embedOpenRouterMedia(oai);
        expect(oai[0].content.filter(p => p.type === 'file')).toHaveLength(2);
    });
});
