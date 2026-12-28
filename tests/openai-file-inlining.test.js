// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import {
    appendFilePartToContent,
    inferAttachmentFilename,
    isOpenAIFileInliningEnabled,
    processMessageFileAttachments,
    resolveInlineFilePart,
    resolveSkippedFilesWarningReason,
} from '../public/scripts/lib/openai-file-inlining.js';
import { chat_completion_sources } from '../public/scripts/lib/openai-streaming-reply.js';
import { prepareContentForTokenCount } from '../public/scripts/lib/tool-result.js';

function makeFetchBlobImpl(byUrl) {
    const requestedUrls = [];
    const fetchImpl = jest.fn(async (url) => {
        requestedUrls.push(String(url));
        const entry = byUrl[String(url)];
        if (!entry) {
            return { ok: false, status: 404, statusText: 'Not Found' };
        }
        if (entry.throwError) {
            throw entry.throwError;
        }
        return {
            ok: true,
            status: 200,
            statusText: 'OK',
            blob: async () => new Blob([entry.bytes], { type: entry.blobType }),
        };
    });
    return { fetchImpl, requestedUrls };
}

describe('isOpenAIFileInliningEnabled', () => {
    test('evaluates protocol support and media_inlining toggle cleanly', () => {
        for (const source of [
            chat_completion_sources.OPENAI,
            chat_completion_sources.OPENAI_RESPONSES,
            chat_completion_sources.CLAUDE,
            chat_completion_sources.MAKERSUITE,
            chat_completion_sources.VERTEXAI,
            chat_completion_sources.OPENROUTER,
            chat_completion_sources.CUSTOM,
        ]) {
            expect(isOpenAIFileInliningEnabled({ media_inlining: true, chat_completion_source: source })).toBe(true);
            expect(isOpenAIFileInliningEnabled({ media_inlining: false, chat_completion_source: source })).toBe(false);
        }

        expect(isOpenAIFileInliningEnabled({
            media_inlining: true,
            chat_completion_source: chat_completion_sources.COHERE,
        })).toBe(false);

        expect(isOpenAIFileInliningEnabled(
            { media_inlining: true, chat_completion_source: chat_completion_sources.OPENAI },
            { mainApi: 'textgenerationwebui' },
        )).toBe(false);
    });
});

describe('resolveInlineFilePart and canonical file part assembly', () => {
    test('fetches document bytes via encoded URL, restores canonical MIME, builds canonical file part, and keeps base64 out of tokenizer payload', async () => {
        const pdfBytes = Buffer.from('%PDF-1.7 test-pdf');
        const pptxBytes = Buffer.from('PK\x03\x04test-pptx');
        const { fetchImpl, requestedUrls } = makeFetchBlobImpl({
            '/user/files/%E6%8A%A5%E5%91%8A%20%231%25.pdf': {
                bytes: pdfBytes,
                blobType: 'application/pdf',
            },
            '/user/files/1700_deck.pptx': {
                bytes: pptxBytes,
                blobType: 'application/octet-stream',
            },
        });

        let content = 'Please review these documents.';

        const pdfPart = await resolveInlineFilePart({
            url: '/user/files/报告 #1%.pdf',
            name: '报告 #1%.pdf',
            mimeType: 'application/pdf',
            binary: true,
        }, { fetchImpl });
        expect(pdfPart).not.toBeNull();
        content = appendFilePartToContent(content, pdfPart);

        const pptxPart = await resolveInlineFilePart({
            url: '/user/files/1700_deck.pptx',
            name: 'Quarterly Deck.pptx',
            mimeType: 'application/octet-stream',
            binary: true,
        }, { fetchImpl });
        expect(pptxPart).not.toBeNull();
        content = appendFilePartToContent(content, pptxPart);

        expect(requestedUrls).toEqual([
            '/user/files/%E6%8A%A5%E5%91%8A%20%231%25.pdf',
            '/user/files/1700_deck.pptx',
        ]);

        const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        expect(content).toEqual([
            { type: 'text', text: 'Please review these documents.' },
            {
                type: 'file',
                file: {
                    filename: '报告 #1%.pdf',
                    file_data: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
                },
            },
            {
                type: 'file',
                file: {
                    filename: 'Quarterly Deck.pptx',
                    file_data: `data:${pptxMime};base64,${pptxBytes.toString('base64')}`,
                },
            },
        ]);

        // Tokenizer payload must never receive raw base64 file_data
        expect(prepareContentForTokenCount(content).content).toBe('Please review these documents.');
    });

    test('infers filename from URL basename when fileMeta.name is omitted and avoids inventing names for data/blob URLs', async () => {
        const docxBytes = Buffer.from('PK\x03\x04docx');
        const { fetchImpl } = makeFetchBlobImpl({
            '/user/files/123_summary.docx': {
                bytes: docxBytes,
                blobType: '',
            },
        });

        const part = await resolveInlineFilePart(
            { url: '/user/files/123_summary.docx', binary: true },
            { fetchImpl },
        );
        expect(part).toEqual({
            type: 'file',
            file: {
                filename: '123_summary.docx',
                file_data: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docxBytes.toString('base64')}`,
            },
        });

        expect(inferAttachmentFilename({}, 'data:application/pdf;base64,JVBERi0=', true)).toBe('');
        expect(inferAttachmentFilename({}, 'blob:https://example.com/uuid-1', false)).toBe('');
        expect(inferAttachmentFilename({}, '/user/files/%E6%96%87%E6%A1%A3.pdf?v=2#top', false)).toBe('文档.pdf');
    });

    test('normalizes inline data URLs directly without calling fetch', async () => {
        const pdfBase64 = Buffer.from('%PDF-1.7 inline').toString('base64');
        const fetchImpl = jest.fn();

        const part = await resolveInlineFilePart({
            file_data: `data:application/octet-stream;base64,${pdfBase64}`,
            name: 'manual.pdf',
        }, { fetchImpl });

        expect(fetchImpl).not.toHaveBeenCalled();
        expect(part).toEqual({
            type: 'file',
            file: {
                filename: 'manual.pdf',
                file_data: `data:application/pdf;base64,${pdfBase64}`,
            },
        });

        const aliasPart = await resolveInlineFilePart({
            file_data: `data:application/pdf;base64,${pdfBase64}`,
            filename: 'alias.pdf',
        }, { fetchImpl });
        expect(aliasPart).toEqual({
            type: 'file',
            file: {
                filename: 'alias.pdf',
                file_data: `data:application/pdf;base64,${pdfBase64}`,
            },
        });

        // Empty base64 payload returns null
        expect(await resolveInlineFilePart('data:application/pdf;base64,', { fetchImpl })).toBeNull();
    });

    test('calls onError on fetch failure when !dryRun and stays quiet on dryRun without returning a part', async () => {
        const { fetchImpl } = makeFetchBlobImpl({});
        const onError = jest.fn();
        const onLogError = jest.fn();

        const dryPart = await resolveInlineFilePart(
            { url: '/user/files/missing.pdf', name: 'missing.pdf', binary: true },
            { dryRun: true, fetchImpl, onError, onLogError },
        );
        expect(dryPart).toBeNull();
        expect(onLogError).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();

        const livePart = await resolveInlineFilePart(
            { url: '/user/files/missing.pdf', name: 'missing.pdf', binary: true },
            { dryRun: false, fetchImpl, onError, onLogError },
        );
        expect(livePart).toBeNull();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({
            rawUrl: '/user/files/missing.pdf',
            reason: 'HTTP 404 Not Found',
        }));
    });
});

describe('processMessageFileAttachments and skipped-file warning decisions', () => {
    const pptxAttachment = {
        url: '/user/files/1_deck.pptx',
        name: 'Deck.pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        binary: true,
    };
    const pdfAttachment = {
        url: '/user/files/1_manual.pdf',
        name: 'Manual.pdf',
        mimeType: 'application/pdf',
        binary: true,
    };

    test('attaches canonical file parts when file inlining is enabled without warnings', async () => {
        const pptxBytes = Buffer.from('PK\x03\x04slide-deck');
        const { fetchImpl } = makeFetchBlobImpl({
            '/user/files/1_deck.pptx': {
                bytes: pptxBytes,
                blobType: 'application/octet-stream',
            },
        });

        let content = 'Summarize the slides.';
        const outcome = await processMessageFileAttachments({
            files: [
                pptxAttachment,
                { url: '/user/files/1_notes.txt', name: 'notes.txt', binary: false },
            ],
            fileInlining: isOpenAIFileInliningEnabled({
                media_inlining: true,
                chat_completion_source: chat_completion_sources.OPENAI,
            }),
            mediaInlining: true,
            isLatestUserMessage: true,
            dryRun: false,
            attachFile: async (file) => {
                const part = await resolveInlineFilePart(file, { fetchImpl });
                if (!part) return false;
                content = appendFilePartToContent(content, part);
                return true;
            },
        });

        expect(outcome).toEqual({ attachedCount: 1, warningReason: null });
        expect(content).toEqual([
            { type: 'text', text: 'Summarize the slides.' },
            {
                type: 'file',
                file: {
                    filename: 'Deck.pptx',
                    file_data: `data:application/vnd.openxmlformats-officedocument.presentationml.presentation;base64,${pptxBytes.toString('base64')}`,
                },
            },
        ]);
    });

    test('warns on latest user message with unextractable binary doc when media_inlining is disabled', async () => {
        const attachFile = jest.fn(async () => true);
        const outcome = await processMessageFileAttachments({
            files: [pptxAttachment],
            fileInlining: isOpenAIFileInliningEnabled({
                media_inlining: false,
                chat_completion_source: chat_completion_sources.OPENAI,
            }),
            mediaInlining: false,
            isLatestUserMessage: true,
            dryRun: false,
            attachFile,
        });

        expect(attachFile).not.toHaveBeenCalled();
        expect(outcome).toEqual({ attachedCount: 0, warningReason: 'media_inlining_disabled' });
    });

    test('warns on latest user message with unextractable binary doc when API source does not support native files', async () => {
        const attachFile = jest.fn(async () => true);
        const outcome = await processMessageFileAttachments({
            files: [pptxAttachment],
            fileInlining: isOpenAIFileInliningEnabled({
                media_inlining: true,
                chat_completion_source: chat_completion_sources.COHERE,
            }),
            mediaInlining: true,
            isLatestUserMessage: true,
            dryRun: false,
            attachFile,
        });

        expect(attachFile).not.toHaveBeenCalled();
        expect(outcome).toEqual({ attachedCount: 0, warningReason: 'source_unsupported' });
    });

    test('does not warn for built-in extractable PDF/EPUB, non-latest messages, or during dryRun', () => {
        expect(resolveSkippedFilesWarningReason({
            activeFiles: [pdfAttachment],
            fileInlining: false,
            mediaInlining: false,
            isLatestUserMessage: true,
            dryRun: false,
        })).toBeNull();

        expect(resolveSkippedFilesWarningReason({
            activeFiles: [pptxAttachment],
            fileInlining: false,
            mediaInlining: false,
            isLatestUserMessage: true,
            dryRun: true,
        })).toBeNull();

        expect(resolveSkippedFilesWarningReason({
            activeFiles: [pptxAttachment],
            fileInlining: false,
            mediaInlining: false,
            isLatestUserMessage: false,
            dryRun: false,
        })).toBeNull();
    });
});
