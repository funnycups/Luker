// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
    CHAT_ARCHIVE_FORMAT,
    CHAT_ARCHIVE_KINDS,
    CHAT_ARCHIVE_VERSION,
    buildChatSessionExport,
    collectArchiveAssetsForSessions,
    importChatSessionArchive,
} from '../../public/scripts/lens-shared/chat-session-archive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JSZIP_PATH = path.resolve(__dirname, '../../public/lib/jszip.min.js');

function loadRealJsZip() {
    const code = fs.readFileSync(JSZIP_PATH, 'utf8');
    const sandbox = {
        window: {},
        self: {},
        globalThis: {},
        setTimeout,
        clearTimeout,
        Uint8Array,
        ArrayBuffer,
        Buffer,
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox);
    return sandbox.JSZip;
}

describe('lens-shared/chat-session-archive', () => {
    const realJsZip = loadRealJsZip();

    test('exports text-only sessions as .json and round-trips cleanly while sanitizing Workbench Ask Undo metadata', async () => {
        const askSession = {
            id: 's_orig_1',
            kind: 'ask',
            title: 'Debug prompt',
            createdAt: 1000,
            updatedAt: 2000,
            turns: [
                { role: 'user', text: 'Why is WI missing?', at: 1000 },
                {
                    role: 'ai',
                    turnId: 'turn_old_1',
                    historyId: 'hist_local_only',
                    status: 'in_progress',
                    answer: 'Found it',
                    changes: [{ resourceId: 'r1', path: '/worldbooks/all/A/entries/1.json', action: 'modify', unifiedDiff: '-a\n+b' }],
                    at: 2000,
                },
            ],
        };

        const exported = await buildChatSessionExport({
            kind: CHAT_ARCHIVE_KINDS.WORKBENCH_ASK,
            sessions: [askSession],
            baseFilename: 'ask-text',
            loadJsZip: async () => realJsZip,
        });

        expect(exported.format).toBe('json');
        expect(exported.filename).toBe('ask-text.json');
        expect(exported.assetCount).toBe(0);

        const parsedText = await exported.blob.text();
        const envelope = JSON.parse(parsedText);
        expect(envelope.format).toBe(CHAT_ARCHIVE_FORMAT);
        expect(envelope.version).toBe(CHAT_ARCHIVE_VERSION);

        const imported = await importChatSessionArchive({
            file: exported.blob,
            expectedKind: CHAT_ARCHIVE_KINDS.WORKBENCH_ASK,
            loadJsZip: async () => realJsZip,
        });

        expect(imported.warnings).toEqual([]);
        expect(imported.sessions).toHaveLength(1);
        expect(imported.sessions[0].imported).toBe(true);
        expect(imported.sessions[0].turns[1].historyId).toBeUndefined();
        expect(imported.sessions[0].turns[1].imported).toBe(true);
        expect(imported.sessions[0].turns[1].status).toBe('interrupted');
    });

    test('exports SD Studio sessions with gallery images and user attachments as a real .zip and rewrites every path on import', async () => {
        const rawImageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
        const rawRefBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
        const serverFiles = new Map([
            ['/user/images/_studio/gen_1.png', { bytes: rawImageBytes, mime: 'image/png' }],
            ['/user/images/_ai_attachments/ref_1.png', { bytes: rawRefBytes, mime: 'image/png' }],
        ]);

        const studioSession = {
            id: 'studio_orig',
            title: 'Moonlit castle',
            presetId: 'preset_a',
            visualReview: true,
            attachedReferences: [{ imagePath: '/user/images/_studio/gen_1.png', role: 'source' }],
            createdAt: 100,
            updatedAt: 200,
            messages: [
                {
                    id: 'm1',
                    role: 'user',
                    content: 'Draw this castle',
                    attachments: [{ path: '/user/images/_ai_attachments/ref_1.png', name: 'ref.png', mime: 'image/png' }],
                },
            ],
            images: [
                {
                    id: 'img_1',
                    messageId: 'm2',
                    prompt: 'moonlit castle',
                    imageUrl: '/user/images/_studio/gen_1.png',
                    sourceImageId: '/user/images/_ai_attachments/ref_1.png',
                    characterImageIds: ['/user/images/_ai_attachments/ref_1.png'],
                    status: 'ready',
                },
            ],
        };

        const collected = collectArchiveAssetsForSessions(CHAT_ARCHIVE_KINDS.SD_STUDIO, [studioSession]);
        expect(collected.map(a => a.bucket).sort()).toEqual(['ai_image', 'studio_image']);

        const fetchFn = jest.fn(async (url) => {
            const hit = serverFiles.get(url);
            if (!hit) return { ok: false, status: 404, headers: { get: () => '' } };
            return {
                ok: true,
                status: 200,
                headers: { get: () => hit.mime },
                arrayBuffer: async () => hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength),
            };
        });

        const exported = await buildChatSessionExport({
            kind: CHAT_ARCHIVE_KINDS.SD_STUDIO,
            sessions: [studioSession],
            baseFilename: 'studio-bundle',
            fetchFn,
            loadJsZip: async () => realJsZip,
        });

        expect(exported.format).toBe('zip');
        expect(exported.filename).toBe('studio-bundle.zip');
        expect(exported.assetCount).toBe(2);
        expect(exported.warnings).toEqual([]);

        const uploadAttachment = jest.fn(async () => ({ path: '/user/images/_ai_attachments/ref_reimported.png' }));
        const uploadStudioImage = jest.fn(async () => '/user/images/_studio/gen_reimported.png');

        const imported = await importChatSessionArchive({
            file: exported.blob,
            expectedKind: CHAT_ARCHIVE_KINDS.SD_STUDIO,
            loadJsZip: async () => realJsZip,
            uploadAttachment,
            uploadStudioImage,
        });

        expect(imported.assetCount).toBe(2);
        expect(imported.warnings).toEqual([]);
        const [restored] = imported.sessions;
        expect(restored.messages[0].attachments[0].path).toBe('/user/images/_ai_attachments/ref_reimported.png');
        expect(restored.images[0].imageUrl).toBe('/user/images/_studio/gen_reimported.png');
        expect(restored.images[0].sourceImageId).toBe('/user/images/_ai_attachments/ref_reimported.png');
        expect(restored.images[0].characterImageIds).toEqual(['/user/images/_ai_attachments/ref_reimported.png']);
        expect(restored.attachedReferences[0].imagePath).toBe('/user/images/_studio/gen_reimported.png');
    });

    test('rejects archive kind mismatches and rolls back uploaded attachments when import fails midway', async () => {
        const cardSession = {
            id: 'sess_1',
            summary: 'Fix button',
            messages: [
                {
                    role: 'user',
                    content: 'Attach two files',
                    attachments: [
                        { path: '/user/images/_ai_attachments/a.png', name: 'a.png', kind: 'image' },
                        { path: '/user/files/_ai_attachments/b.txt', name: 'b.txt', kind: 'file' },
                    ],
                },
            ],
        };

        const fetchFn = jest.fn(async () => ({
            ok: true,
            status: 200,
            headers: { get: () => 'application/octet-stream' },
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        }));

        const exported = await buildChatSessionExport({
            kind: CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO,
            sessions: [cardSession],
            fetchFn,
            loadJsZip: async () => realJsZip,
        });
        expect(exported.format).toBe('zip');

        // Kind mismatch rejected before any upload
        await expect(importChatSessionArchive({
            file: exported.blob,
            expectedKind: CHAT_ARCHIVE_KINDS.WORKBENCH_ASK,
            loadJsZip: async () => realJsZip,
        })).rejects.toThrow(/type mismatch/i);

        // Partial upload failure rolls back already-uploaded attachment
        const deleted = [];
        let calls = 0;
        const uploadAttachment = jest.fn(async () => {
            calls += 1;
            if (calls === 1) return { path: '/user/images/_ai_attachments/new_a.png' };
            throw new Error('disk full');
        });
        const deleteAttachments = jest.fn(async (_ctx, paths) => {
            deleted.push(...paths);
            return { deleted: paths, missing: [], failed: [] };
        });

        await expect(importChatSessionArchive({
            file: exported.blob,
            expectedKind: CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO,
            loadJsZip: async () => realJsZip,
            uploadAttachment,
            deleteAttachments,
        })).rejects.toThrow(/disk full/);

        expect(deleted).toEqual(['/user/images/_ai_attachments/new_a.png']);
    });
});
