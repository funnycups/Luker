/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
    createImageAttachmentTray,
    renderMessageAttachments,
} from '../../public/scripts/lens-shared/image-attachments.js';
import {
    askSystemPrompt,
    buildAskHistory,
    runAsk,
} from '../../public/scripts/extensions/workbench/model/ask.js';
import {
    IMAGE_ESTIMATE_TOKENS,
    compactAgentHistory,
    estimateMessageTokens,
} from '../../public/scripts/extensions/workbench/model/compaction.js';
import {
    createSessionStore,
    titleFrom,
} from '../../public/scripts/extensions/workbench/model/sessions.js';
import { resolveAskBudget } from '../../public/scripts/extensions/workbench/source-luker.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

async function waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createFakeMixedServer() {
    const files = new Map();
    let seq = 0;
    const beginCalls = [];
    const deletedImageBatches = [];
    const deletedFileBatches = [];
    const copiedImageBatches = [];
    const copiedFileBatches = [];

    const fetchFn = jest.fn(async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        if (url === '/api/ai/turns/begin' && init.method === 'POST') {
            beginCalls.push(body);
            const usedNames = new Set();
            const mounted = (Array.isArray(body.attachments) ? body.attachments : []).map(att => {
                const rawName = String(att.name || att.path.split('/').pop() || 'file');
                let vName = rawName;
                if (usedNames.has(vName.toLowerCase())) {
                    const dot = rawName.lastIndexOf('.');
                    const stem = dot > 0 ? rawName.slice(0, dot) : rawName;
                    const ext = dot > 0 ? rawName.slice(dot) : '';
                    let n = 2;
                    while (usedNames.has(`${stem}-${n}${ext}`.toLowerCase())) n += 1;
                    vName = `${stem}-${n}${ext}`;
                }
                usedNames.add(vName.toLowerCase());
                return {
                    path: att.path,
                    vfsPath: `/attachments/${vName}`,
                    name: rawName,
                    mime: att.mime || 'application/octet-stream',
                    size: att.size ?? 0,
                    kind: att.kind || (att.path.includes('/user/files/') ? 'file' : 'image'),
                };
            });
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, attachments: mounted }) };
        }
        if (url === '/api/ai/turns/finalize' && init.method === 'POST') {
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
        }
        if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') {
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url === '/api/images/upload' && init.method === 'POST') {
            seq += 1;
            const p = `/user/images/${body.ch_name}/img_${seq}.${body.format}`;
            files.set(p, { bytes: Buffer.from(body.image, 'base64'), mime: `image/${body.format === 'jpg' ? 'jpeg' : body.format}` });
            return { ok: true, status: 200, json: async () => ({ path: p }) };
        }
        if (url === '/api/files/upload-attachment' && init.method === 'POST') {
            seq += 1;
            const ext = String(body.name || '').includes('.') ? `.${String(body.name).split('.').pop().toLowerCase()}` : '';
            const bytes = Buffer.from(body.data, 'base64');
            const p = `/user/files/_ai_attachments/file_${seq}${ext}`;
            const mime = ext === '.pdf' ? 'application/pdf' : (ext === '.json' ? 'application/json' : 'text/plain');
            files.set(p, { bytes, mime });
            return { ok: true, status: 200, json: async () => ({ path: p, size: bytes.length }) };
        }
        if (url === '/api/images/copy' && init.method === 'POST') {
            copiedImageBatches.push(body.paths);
            const copies = {};
            const missing = [];
            for (const src of body.paths) {
                const entry = files.get(src);
                if (!entry) { missing.push(src); continue; }
                seq += 1;
                const dst = `/user/images/_ai_attachments/img_copy_${seq}.png`;
                files.set(dst, { bytes: Buffer.from(entry.bytes), mime: entry.mime });
                copies[src] = dst;
            }
            return { ok: true, status: 200, json: async () => ({ copies, missing }) };
        }
        if (url === '/api/files/copy' && init.method === 'POST') {
            copiedFileBatches.push(body.paths);
            const copies = {};
            const missing = [];
            for (const src of body.paths) {
                const entry = files.get(src);
                if (!entry) { missing.push(src); continue; }
                seq += 1;
                const ext = src.includes('.') ? `.${src.split('.').pop()}` : '';
                const dst = `/user/files/_ai_attachments/file_copy_${seq}${ext}`;
                files.set(dst, { bytes: Buffer.from(entry.bytes), mime: entry.mime });
                copies[src] = dst;
            }
            return { ok: true, status: 200, json: async () => ({ copies, missing }) };
        }
        if (url === '/api/images/delete-batch' && init.method === 'POST') {
            deletedImageBatches.push(body.paths);
            const deleted = [];
            const missing = [];
            for (const p of body.paths) {
                if (files.delete(p)) deleted.push(p);
                else missing.push(p);
            }
            return { ok: true, status: 200, json: async () => ({ deleted, missing, failed: [] }) };
        }
        if (url === '/api/files/delete-batch' && init.method === 'POST') {
            deletedFileBatches.push(body.paths);
            const deleted = [];
            const failed = [];
            for (const p of body.paths) {
                if (files.delete(p)) deleted.push(p);
                else failed.push({ path: p, code: 'not_found', error: 'File not found' });
            }
            return { ok: true, status: 200, json: async () => ({ ok: true, deleted, failed }) };
        }
        if ((!init.method || init.method === 'GET') && files.has(url)) {
            const entry = files.get(url);
            return {
                ok: true,
                status: 200,
                blob: async () => new Blob([entry.bytes], { type: entry.mime }),
            };
        }
        return { ok: false, status: 404, statusText: 'Not Found', text: async () => 'Not Found' };
    });

    return {
        files,
        fetchFn,
        beginCalls,
        deletedImageBatches,
        deletedFileBatches,
        copiedImageBatches,
        copiedFileBatches,
    };
}

function createMemoryGlobalCtx() {
    const state = new Map();
    return {
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }),
        getGlobalState: jest.fn(async (ns) => ({ ok: true, state: state.has(ns) ? JSON.parse(JSON.stringify(state.get(ns))) : null })),
        updateGlobalState: jest.fn(async (ns, updater) => {
            const cur = state.has(ns) ? JSON.parse(JSON.stringify(state.get(ns))) : null;
            const next = await updater(cur);
            if (next === null || next === undefined) return { ok: true, state: cur };
            state.set(ns, JSON.parse(JSON.stringify(next)));
            return { ok: true, state: JSON.parse(JSON.stringify(next)) };
        }),
        deleteGlobalState: jest.fn(async (ns) => {
            state.delete(ns);
            return { ok: true };
        }),
    };
}

describe('Workbench ordinary file attachments & LukerVfs /attachments/ wiring', () => {
    let origFetch;
    let origLuker;
    let origCreateObjectUrl;
    let origRevokeObjectUrl;
    let server;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origLuker = globalThis.Luker;
        origCreateObjectUrl = URL.createObjectURL;
        origRevokeObjectUrl = URL.revokeObjectURL;
        server = createFakeMixedServer();
        globalThis.fetch = server.fetchFn;
        URL.createObjectURL = jest.fn(() => 'blob:fake-preview');
        URL.revokeObjectURL = jest.fn();
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        globalThis.Luker = origLuker;
        URL.createObjectURL = origCreateObjectUrl;
        URL.revokeObjectURL = origRevokeObjectUrl;
        document.body.innerHTML = '';
    });

    test('askSystemPrompt documents /attachments/ read-only mount and resolveAskBudget computes acceptsFiles by wire protocol', () => {
        expect(askSystemPrompt()).toContain('/attachments/');

        const makeCtx = (mainApi, source, mediaInlining = true) => ({
            mainApi,
            chatCompletionSettings: {
                chat_completion_source: source,
                media_inlining: mediaInlining,
                openai_max_context: 128000,
                openai_max_tokens: 4096,
            },
            presets: {
                getLive: () => ({
                    body: {
                        openai_max_context: 128000,
                        openai_max_tokens: 4096,
                        media_inlining: mediaInlining,
                    },
                }),
            },
            extensionSettings: {},
        });

        expect(resolveAskBudget(makeCtx('openai', 'openai', true)).acceptsFiles).toBe(true);
        expect(resolveAskBudget(makeCtx('openai', 'openai_responses', true)).acceptsFiles).toBe(true);
        expect(resolveAskBudget(makeCtx('openai', 'claude', true)).acceptsFiles).toBe(true);
        expect(resolveAskBudget(makeCtx('openai', 'makersuite', true)).acceptsFiles).toBe(true);
        expect(resolveAskBudget(makeCtx('openai', 'cohere', true)).acceptsFiles).toBe(false);
        expect(resolveAskBudget(makeCtx('openai', 'openai', false)).acceptsFiles).toBe(false);
        expect(resolveAskBudget(makeCtx('kobold', 'openai', true)).acceptsFiles).toBe(false);
    });

    test('runAsk registers deduplicated history + current attachment manifest on turns/begin and hydrates VFS annotations + native PDF parts', async () => {
        const logPath = '/user/files/_ai_attachments/log1.log';
        const pdfPath = '/user/files/_ai_attachments/spec1.pdf';
        const dupLogPath = '/user/files/_ai_attachments/log2.log';
        server.files.set(logPath, { bytes: Buffer.from('error line 1\n'), mime: 'text/plain' });
        server.files.set(dupLogPath, { bytes: Buffer.from('error line 2\n'), mime: 'text/plain' });
        server.files.set(pdfPath, { bytes: Buffer.from('%PDF-1.7\n'), mime: 'application/pdf' });

        const history = buildAskHistory([
            {
                role: 'user',
                text: 'Check first log',
                attachments: [{ path: logPath, name: 'app.log', mime: 'text/plain', size: 13, kind: 'file' }],
            },
            { role: 'ai', answer: 'Reviewed first log.' },
        ]);

        let outboundWithFiles = null;
        await runAsk({
            question: 'Now compare second log and PDF',
            attachments: [
                { path: dupLogPath, name: 'app.log', mime: 'text/plain', size: 13, kind: 'file' },
                { path: pdfPath, name: 'spec.pdf', mime: 'application/pdf', size: 9, kind: 'file' },
            ],
            history,
            sessionId: 'sess-mixed',
            acceptsImages: true,
            acceptsFiles: true,
            request: async (messages) => {
                outboundWithFiles = messages;
                return { text: 'Done.', calls: [] };
            },
        });

        expect(server.beginCalls).toHaveLength(1);
        expect(server.beginCalls[0].attachments.map(a => a.path)).toEqual([logPath, dupLogPath, pdfPath]);

        // Historical turn carries first /attachments/app.log annotation (plain string since no inline media parts)
        expect(typeof outboundWithFiles[1].content).toBe('string');
        expect(outboundWithFiles[1].content).toContain('/attachments/app.log');

        // Current turn disambiguates second log to /attachments/app-2.log and inlines canonical PDF file part
        expect(Array.isArray(outboundWithFiles[3].content)).toBe(true);
        expect(outboundWithFiles[3].content[0].text).toContain('/attachments/app-2.log');
        expect(outboundWithFiles[3].content[0].text).toContain('/attachments/spec.pdf');
        expect(outboundWithFiles[3].content[1]).toEqual({
            type: 'file',
            file: {
                filename: 'spec.pdf',
                file_data: `data:application/pdf;base64,${Buffer.from('%PDF-1.7\n').toString('base64')}`,
            },
        });

        // With acceptsFiles: false, PDF stays as a VFS annotation only
        let outboundNoFiles = null;
        await runAsk({
            question: 'Inspect via tools only',
            attachments: [{ path: pdfPath, name: 'spec.pdf', mime: 'application/pdf', size: 9, kind: 'file' }],
            sessionId: 'sess-nofiles',
            acceptsImages: true,
            acceptsFiles: false,
            request: async (messages) => {
                outboundNoFiles = messages;
                return { text: 'Done.', calls: [] };
            },
        });
        expect(typeof outboundNoFiles[1].content).toBe('string');
        expect(outboundNoFiles[1].content).toContain('/attachments/spec.pdf');
    });

    test('compaction token estimation and transcript formatting distinguish files from images, and sessions cleanup deletes both stores', async () => {
        const textFileTokens = estimateMessageTokens([
            {
                role: 'user',
                content: 'Inspect log',
                attachments: [{ path: '/user/files/_ai_attachments/a.log', name: 'a.log', mime: 'text/plain', size: 50000, kind: 'file' }],
            },
        ]);
        expect(textFileTokens).toBeLessThan(IMAGE_ESTIMATE_TOKENS);

        let seenTranscript = '';
        await compactAgentHistory({
            messages: [
                { role: 'system', content: 'sys' },
                {
                    role: 'user',
                    content: 'Check log',
                    attachments: [{ path: '/user/files/_ai_attachments/a.log', name: 'a.log', kind: 'file' }],
                },
                { role: 'assistant', content: 'Checked.' },
                { role: 'user', content: 'Next step' },
            ],
            generateSummary: async ({ transcript }) => {
                seenTranscript = transcript;
                return 'Summary';
            },
        });
        expect(seenTranscript).toContain('[File attachment: a.log (/user/files/_ai_attachments/a.log)]');
        expect(seenTranscript).not.toContain('[Image attachment: /user/files/_ai_attachments/a.log]');

        expect(titleFrom('', [{ path: '/user/files/_ai_attachments/a.log', name: 'server.log', kind: 'file' }])).toBe('server.log');
        expect(titleFrom('', [
            { path: '/user/files/_ai_attachments/a.log', name: 'a.log', kind: 'file' },
            { path: '/user/files/_ai_attachments/b.json', name: 'b.json', kind: 'file' },
        ])).toBe('[File] (2)');

        const ctx = createMemoryGlobalCtx();
        const store = createSessionStore(ctx);
        server.files.set('/user/images/_ai_attachments/i.png', { bytes: Buffer.from([1, 2]), mime: 'image/png' });
        server.files.set('/user/files/_ai_attachments/f.txt', { bytes: Buffer.from('abc'), mime: 'text/plain' });

        const sess = await store.create({
            kind: 'ask',
            title: 'Mixed',
            turns: [{
                role: 'user',
                text: 'hi',
                attachments: [
                    { path: '/user/images/_ai_attachments/i.png', name: 'i.png', kind: 'image' },
                    { path: '/user/files/_ai_attachments/f.txt', name: 'f.txt', kind: 'file' },
                ],
            }],
        }, { scope: 'global' });

        await store.remove(sess.id, { scope: 'global' });
        expect(server.files.has('/user/images/_ai_attachments/i.png')).toBe(false);
        expect(server.files.has('/user/files/_ai_attachments/f.txt')).toBe(false);
    });

    test('createImageAttachmentTray defaults to image-only while acceptMode="all" accepts ordinary files and renders file chips & message cards', () => {
        const defaultErrors = [];
        const imageOnlyTray = createImageAttachmentTray({
            onError: (msg) => defaultErrors.push(msg),
        });
        expect(imageOnlyTray.fileInput.getAttribute('accept')).toBe('image/*');
        const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
        expect(imageOnlyTray.addFiles([txtFile])).toBe(0);
        expect(defaultErrors).toHaveLength(1);
        imageOnlyTray.destroy();

        const allTray = createImageAttachmentTray({ acceptMode: 'all' });
        expect(allTray.fileInput.hasAttribute('accept')).toBe(false);
        const pngFile = new File([Uint8Array.from([1, 2, 3])], 'pic.png', { type: 'image/png' });
        expect(allTray.addFiles([txtFile, pngFile])).toBe(2);
        expect(allTray.trayEl.querySelectorAll('[data-lw-role="att-chip"]')).toHaveLength(2);
        expect(allTray.trayEl.querySelector('.lw-att-file-chip')?.textContent).toContain('notes.txt');
        allTray.destroy();

        const rendered = renderMessageAttachments([
            { path: '/user/images/_ai_attachments/p.png', name: 'p.png', kind: 'image' },
            { path: '/user/files/_ai_attachments/f.json', name: 'card.json', mime: 'application/json', size: 2048, kind: 'file' },
        ]);
        expect(rendered.querySelector('[data-lw-role="msg-att-thumb"]')).not.toBeNull();
        const fileCard = rendered.querySelector('[data-lw-role="msg-att-file"]');
        expect(fileCard).not.toBeNull();
        expect(fileCard.getAttribute('href')).toBe('/user/files/_ai_attachments/f.json');
        expect(fileCard.textContent).toContain('card.json');
    });

    test('Ask page uploads mixed file + image attachments, forks copies across both stores, and renders file cards', async () => {
        const ctx = createMemoryGlobalCtx();
        globalThis.Luker = { getContext: () => ctx };
        const store = createSessionStore(ctx);

        const app = {
            sessions: store,
            askProviders: () => [],
            iterateTargets: () => [],
            suggestions: () => [],
            settings: () => ({ ask: {} }),
            snapshot: () => ({}),
            source: {
                resolveAskBudget: () => ({ maxContext: 128000, maxTokens: 4096, acceptsImages: true, acceptsFiles: true }),
                aiRequest: jest.fn(async () => ({ text: 'Analyzed JSON and screenshot.', calls: [] })),
            },
            toast: jest.fn(),
            isOpen: () => true,
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        const fileInput = page.el.querySelector('[data-lw-role="att-file-input"]');
        expect(fileInput.hasAttribute('accept')).toBe(false);

        const jsonFile = new File(['{"hp":100}'], 'state.json', { type: 'application/json' });
        const imgFile = new File([Uint8Array.from([1, 2, 3, 4])], 'shot.png', { type: 'image/png' });
        Object.defineProperty(fileInput, 'files', { value: [jsonFile, imgFile], configurable: true });
        fileInput.dispatchEvent(new Event('change'));

        page.el.querySelector('.wb-send').click();
        await waitFor(() => page.el.textContent.includes('Analyzed JSON and screenshot.') && !page.el.querySelector('.wb-reads.is-live'));

        expect(page.el.querySelector('[data-lw-role="msg-att-file"]')?.textContent).toContain('state.json');
        expect(page.el.querySelector('[data-lw-role="msg-att-thumb"]')).not.toBeNull();
        expect(server.beginCalls[0].attachments).toHaveLength(2);

        // Branch from here copies both image and file attachments
        const branchBtn = [...page.el.querySelectorAll('.wb-msg-act')].find(b => b.textContent.includes('Branch from here'));
        branchBtn.click();
        await waitFor(() => server.copiedImageBatches.length === 1 && server.copiedFileBatches.length === 1);

        expect(server.copiedImageBatches[0]).toHaveLength(1);
        expect(server.copiedFileBatches[0]).toHaveLength(1);

        page.destroy();
    });

    test('always sends empty attachments manifest on turns/begin when no attachments remain so stale VFS mounts clear', async () => {
        const beginBodies = [];
        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') {
                beginBodies.push(body);
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, attachments: [] }) };
            }
            if (url === '/api/ai/turns/finalize') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        await runAsk({
            question: 'Follow up after removing attachment',
            history: [],
            attachments: [],
            sessionId: 'sess-clear-manifest',
            fetchFn,
            request: async () => ({ text: 'All clear.', calls: [] }),
        });

        expect(beginBodies).toHaveLength(1);
        expect(beginBodies[0].attachments).toEqual([]);
    });
});
