// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';

import {
    AI_FILE_ATTACHMENTS_FOLDER,
    isAiAttachmentPath,
    isAiFileAttachmentPath,
    isAiImageAttachmentPath,
    uploadChatAttachment,
    uploadChatAttachments,
    copyChatAttachments,
    deleteChatAttachments,
    rewriteAttachmentsWithCopyMap,
} from '../../public/scripts/lib/chat-attachments-store.js';

describe('lib/chat-attachments-store', () => {
    test('isAiAttachmentPath strictly confines to managed image and file _ai_attachments directories', () => {
        expect(AI_FILE_ATTACHMENTS_FOLDER).toBe('_ai_attachments');
        expect(isAiImageAttachmentPath('/user/images/_ai_attachments/a.png')).toBe(true);
        expect(isAiFileAttachmentPath('/user/images/_ai_attachments/a.png')).toBe(false);
        expect(isAiFileAttachmentPath('/user/files/_ai_attachments/report.pdf')).toBe(true);
        expect(isAiImageAttachmentPath('/user/files/_ai_attachments/report.pdf')).toBe(false);
        expect(isAiAttachmentPath('/user/images/_ai_attachments/a.png')).toBe(true);
        expect(isAiAttachmentPath('/user/files/_ai_attachments/report.pdf')).toBe(true);
        expect(isAiAttachmentPath('/user/images/_references/a.png')).toBe(false);
        expect(isAiAttachmentPath('/user/files/ordinary.txt')).toBe(false);
        expect(isAiAttachmentPath('/user/images/_ai_attachments/../_references/a.png')).toBe(false);
        expect(isAiAttachmentPath('/user/files/_ai_attachments/../ordinary.txt')).toBe(false);
        expect(isAiAttachmentPath('https://example.com/a.png')).toBe(false);
    });

    test('uploadChatAttachments rolls back already uploaded files when a later file fails', async () => {
        const calls = [];
        let uploadCount = 0;
        const fetchFn = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });
            if (url === '/api/images/upload') {
                uploadCount += 1;
                if (uploadCount === 1) {
                    return { ok: true, status: 200, json: async () => ({ path: '/user/images/_ai_attachments/ok1.png' }) };
                }
                return { ok: false, status: 500, statusText: 'Boom', text: async () => 'disk full' };
            }
            if (url === '/api/images/delete-batch') {
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            throw new Error(`Unexpected url ${url}`);
        });

        const f1 = new File([Uint8Array.from([1, 2, 3])], 'one.png', { type: 'image/png' });
        const f2 = new File([Uint8Array.from([4, 5, 6])], 'two.png', { type: 'image/png' });

        await expect(uploadChatAttachments({ getRequestHeaders: () => ({}) }, [f1, f2], { fetchFn }))
            .rejects.toThrow(/disk full/);

        expect(calls.some(c => c.url === '/api/images/delete-batch' && c.body.paths[0] === '/user/images/_ai_attachments/ok1.png')).toBe(true);
    });

    test('copyChatAttachments and deleteChatAttachments ignore non-attachment paths and rewrite copy maps', async () => {
        const receivedRequests = [];
        const fetchFn = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            receivedRequests.push({ url, paths: body.paths });
            if (url === '/api/images/copy') {
                return { ok: true, status: 200, json: async () => ({ copies: { '/user/images/_ai_attachments/a.png': '/user/images/_ai_attachments/a_copy.png' }, missing: [] }) };
            }
            if (url === '/api/images/delete-batch') {
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            throw new Error(`Unexpected url ${url}`);
        });

        const map = await copyChatAttachments(null, [
            '/user/images/_ai_attachments/a.png',
            '/user/images/_references/other.png',
        ], { fetchFn });
        expect(map.get('/user/images/_ai_attachments/a.png')).toBe('/user/images/_ai_attachments/a_copy.png');

        const rewritten = rewriteAttachmentsWithCopyMap([
            { path: '/user/images/_ai_attachments/a.png', name: 'a.png' },
            { path: '/user/images/_references/other.png', name: 'other.png' },
        ], map);
        expect(rewritten).toEqual([
            { path: '/user/images/_ai_attachments/a_copy.png', name: 'a.png' },
            { path: '/user/images/_references/other.png', name: 'other.png' },
        ]);

        const delRes = await deleteChatAttachments(null, [
            '/user/images/_ai_attachments/a_copy.png',
            '/user/images/_references/other.png',
        ], { fetchFn });
        expect(delRes.deleted).toEqual(['/user/images/_ai_attachments/a_copy.png']);
        expect(receivedRequests).toEqual([
            { url: '/api/images/copy', paths: ['/user/images/_ai_attachments/a.png'] },
            { url: '/api/images/delete-batch', paths: ['/user/images/_ai_attachments/a_copy.png'] },
        ]);
    });

    test('uploadChatAttachment rejects non-images by default and routes mixed image + file uploads with cross-store rollback when allowFiles is true', async () => {
        const textFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
        await expect(uploadChatAttachment(null, textFile, { fetchFn: jest.fn() }))
            .rejects.toThrow(/image/i);

        const calls = [];
        const fetchFn = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });
            if (url === '/api/images/upload') {
                return { ok: true, status: 200, json: async () => ({ path: '/user/images/_ai_attachments/img1.png' }) };
            }
            if (url === '/api/files/upload-attachment') {
                if (body.name === 'fail.exe') {
                    return { ok: false, status: 400, statusText: 'Bad Request', text: async () => 'Forbidden file extension: .exe' };
                }
                return { ok: true, status: 200, json: async () => ({ path: '/user/files/_ai_attachments/f1.txt', size: 5 }) };
            }
            if (url === '/api/images/delete-batch') {
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            if (url === '/api/files/delete-batch') {
                return { ok: true, status: 200, json: async () => ({ ok: true, deleted: body.paths, failed: [] }) };
            }
            throw new Error(`Unexpected url ${url}`);
        });

        const imgFile = new File([Uint8Array.from([1, 2, 3])], 'pic.png', { type: 'image/png' });
        const uploaded = await uploadChatAttachments(null, [imgFile, textFile], { allowFiles: true, fetchFn });
        expect(uploaded).toEqual([
            expect.objectContaining({ path: '/user/images/_ai_attachments/img1.png', name: 'pic.png', mime: 'image/png', kind: 'image' }),
            expect.objectContaining({ path: '/user/files/_ai_attachments/f1.txt', name: 'notes.txt', mime: 'text/plain', size: 5, kind: 'file' }),
        ]);

        // Cross-store rollback when a third file fails
        calls.length = 0;
        const badFile = new File(['bad'], 'fail.exe', { type: 'application/octet-stream' });
        await expect(uploadChatAttachments(null, [imgFile, textFile, badFile], { allowFiles: true, fetchFn }))
            .rejects.toThrow(/Forbidden file extension/);
        expect(calls.some(c => c.url === '/api/images/delete-batch' && c.body.paths.includes('/user/images/_ai_attachments/img1.png'))).toBe(true);
        expect(calls.some(c => c.url === '/api/files/delete-batch' && c.body.paths.includes('/user/files/_ai_attachments/f1.txt'))).toBe(true);
    });

    test('copyChatAttachments and deleteChatAttachments partition mixed image + file paths and roll back on cross-store copy failure', async () => {
        const requests = [];
        let failFileCopy = false;
        const fetchFn = jest.fn(async (url, init) => {
            const body = JSON.parse(init.body);
            requests.push({ url, paths: body.paths });
            if (url === '/api/images/copy') {
                return { ok: true, status: 200, json: async () => ({ copies: { '/user/images/_ai_attachments/i1.png': '/user/images/_ai_attachments/i1_copy.png' }, missing: [] }) };
            }
            if (url === '/api/files/copy') {
                if (failFileCopy) {
                    return { ok: false, status: 500, statusText: 'Error', text: async () => 'disk io error' };
                }
                return { ok: true, status: 200, json: async () => ({ copies: { '/user/files/_ai_attachments/d1.pdf': '/user/files/_ai_attachments/d1_copy.pdf' }, missing: [] }) };
            }
            if (url === '/api/images/delete-batch') {
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            if (url === '/api/files/delete-batch') {
                const deleted = body.paths.filter(p => !p.includes('missing'));
                const failed = body.paths.filter(p => p.includes('missing')).map(path => ({ path, code: 'not_found', error: 'File not found' }));
                return { ok: true, status: 200, json: async () => ({ ok: true, deleted, failed }) };
            }
            throw new Error(`Unexpected url ${url}`);
        });

        const map = await copyChatAttachments(null, [
            '/user/images/_ai_attachments/i1.png',
            '/user/files/_ai_attachments/d1.pdf',
            '/user/files/ordinary.txt',
        ], { fetchFn });
        expect(map.get('/user/images/_ai_attachments/i1.png')).toBe('/user/images/_ai_attachments/i1_copy.png');
        expect(map.get('/user/files/_ai_attachments/d1.pdf')).toBe('/user/files/_ai_attachments/d1_copy.pdf');
        expect(map.size).toBe(2);

        const rewritten = rewriteAttachmentsWithCopyMap([
            { path: '/user/files/_ai_attachments/d1.pdf', name: 'd1.pdf', mime: 'application/pdf', size: 120, kind: 'file' },
        ], map);
        expect(rewritten).toEqual([
            { path: '/user/files/_ai_attachments/d1_copy.pdf', name: 'd1.pdf', mime: 'application/pdf', size: 120, kind: 'file' },
        ]);

        const delRes = await deleteChatAttachments(null, [
            '/user/images/_ai_attachments/i1_copy.png',
            '/user/files/_ai_attachments/d1_copy.pdf',
            '/user/files/_ai_attachments/missing.pdf',
        ], { fetchFn });
        expect(delRes.deleted).toEqual([
            '/user/images/_ai_attachments/i1_copy.png',
            '/user/files/_ai_attachments/d1_copy.pdf',
        ]);
        expect(delRes.missing).toEqual(['/user/files/_ai_attachments/missing.pdf']);
        expect(delRes.failed).toEqual([]);

        // Cross-store rollback when file copy fails after image copy succeeded
        requests.length = 0;
        failFileCopy = true;
        await expect(copyChatAttachments(null, [
            '/user/images/_ai_attachments/i1.png',
            '/user/files/_ai_attachments/d1.pdf',
        ], { fetchFn })).rejects.toThrow(/disk io error/);
        expect(requests.some(r => r.url === '/api/images/delete-batch' && r.paths.includes('/user/images/_ai_attachments/i1_copy.png'))).toBe(true);
    });
});
