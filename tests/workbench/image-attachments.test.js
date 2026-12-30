// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { createSessionStore, titleFrom } from '../../public/scripts/extensions/workbench/model/sessions.js';
import { buildAskHistory, runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';

function createFakeImageServer() {
    const files = new Map();
    let seq = 0;
    const deletedBatches = [];
    const copyCalls = [];

    const fetchFn = jest.fn(async (url, init = {}) => {
        if (url === '/api/ai/turns/begin' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
        }
        if (url === '/api/ai/turns/finalize' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
        }
        if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') {
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url === '/api/images/upload' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            seq += 1;
            const p = `/user/images/${body.ch_name}/img_${seq}.${body.format}`;
            files.set(p, { bytes: Buffer.from(body.image, 'base64'), mime: `image/${body.format === 'jpg' ? 'jpeg' : body.format}` });
            return { ok: true, status: 200, json: async () => ({ path: p }) };
        }
        if (url === '/api/images/copy' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            copyCalls.push(body.paths);
            const copies = {};
            const missing = [];
            for (const src of body.paths) {
                const entry = files.get(src);
                if (!entry) {
                    missing.push(src);
                    continue;
                }
                seq += 1;
                const ext = src.split('.').pop();
                const dst = `/user/images/_ai_attachments/copy_${seq}.${ext}`;
                files.set(dst, { bytes: Buffer.from(entry.bytes), mime: entry.mime });
                copies[src] = dst;
            }
            return { ok: true, status: 200, json: async () => ({ copies, missing }) };
        }
        if (url === '/api/images/delete-batch' && init.method === 'POST') {
            const body = JSON.parse(init.body);
            deletedBatches.push(body.paths);
            const deleted = [];
            const missing = [];
            for (const p of body.paths) {
                if (files.delete(p)) deleted.push(p);
                else missing.push(p);
            }
            return { ok: true, status: 200, json: async () => ({ deleted, missing, failed: [] }) };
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

    return { files, fetchFn, deletedBatches, copyCalls };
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

describe('Workbench AI image attachments (sessions, Ask)', () => {
    let origFetch;
    let origLuker;
    let fakeImg;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        origLuker = globalThis.Luker;
        fakeImg = createFakeImageServer();
        globalThis.fetch = fakeImg.fetchFn;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        globalThis.Luker = origLuker;
    });

    test('sessions.remove and removeMany delete owned _ai_attachments files and titleFrom handles image-only turns', async () => {
        const ctx = createMemoryGlobalCtx();
        const store = createSessionStore(ctx);
        fakeImg.files.set('/user/images/_ai_attachments/s1.png', { bytes: Buffer.from([1, 2]), mime: 'image/png' });
        fakeImg.files.set('/user/images/_ai_attachments/s2.png', { bytes: Buffer.from([3, 4]), mime: 'image/png' });
        fakeImg.files.set('/user/images/_references/keep.png', { bytes: Buffer.from([5, 6]), mime: 'image/png' });

        expect(titleFrom('', [{ path: '/user/images/_ai_attachments/s1.png' }])).toBe('[Image]');

        const s1 = await store.create({
            kind: 'ask',
            title: 'One',
            turns: [{ role: 'user', text: '', attachments: [{ path: '/user/images/_ai_attachments/s1.png' }, { path: '/user/images/_references/keep.png' }] }],
        }, { scope: 'global' });
        const s2 = await store.create({
            kind: 'iterate',
            title: 'Two',
            turns: [{ role: 'user', text: 'fix', attachments: [{ path: '/user/images/_ai_attachments/s2.png' }] }],
        }, { scope: 'global' });

        await store.remove(s1.id, { scope: 'global' });
        expect(fakeImg.files.has('/user/images/_ai_attachments/s1.png')).toBe(false);
        expect(fakeImg.files.has('/user/images/_references/keep.png')).toBe(true);

        await store.removeMany([s2.id], { scope: 'global' });
        expect(fakeImg.files.has('/user/images/_ai_attachments/s2.png')).toBe(false);
    });

    test('runAsk and buildAskHistory replay historical and current images losslessly', async () => {
        const b1 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const b2 = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
        fakeImg.files.set('/user/images/_ai_attachments/t1.png', { bytes: Buffer.from(b1), mime: 'image/png' });
        fakeImg.files.set('/user/images/_ai_attachments/t2.png', { bytes: Buffer.from(b2), mime: 'image/png' });

        const history = buildAskHistory([
            { role: 'user', text: '', attachments: [{ path: '/user/images/_ai_attachments/t1.png' }] },
            { role: 'ai', answer: 'I see image 1' },
        ]);
        expect(history).toEqual([
            { role: 'user', content: '', attachments: [{ path: '/user/images/_ai_attachments/t1.png' }] },
            { role: 'assistant', content: 'I see image 1' },
        ]);

        let capturedMessages = null;
        const result = await runAsk({
            question: 'Compare with this one',
            attachments: [{ path: '/user/images/_ai_attachments/t2.png' }],
            history,
            request: async (messages) => {
                capturedMessages = messages;
                return {
                    text: 'Compared both images.',
                    calls: [],
                };
            },
        });

        expect(result.answer).toBe('Compared both images.');
        expect(Array.isArray(capturedMessages[1].content)).toBe(true);
        expect(capturedMessages[1].content[0]).toEqual({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${Buffer.from(b1).toString('base64')}` },
        });
        expect(Array.isArray(capturedMessages[3].content)).toBe(true);
        expect(capturedMessages[3].content[1]).toEqual({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${Buffer.from(b2).toString('base64')}` },
        });
    });
});
