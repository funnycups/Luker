/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    normalizeImageAttachments,
    collectAttachmentPathsFromRecords,
    hydrateMessagesForLlm,
} from '../../public/scripts/lib/multimodal-messages.js';
import { createSessionStore } from '../../public/scripts/extensions/workbench/model/sessions.js';
import { runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';

async function waitFor(predicate, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createMemoryGlobalCtx() {
    const state = new Map();
    return {
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok-att' }),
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

describe('Review Focus #5: wb_app_capture attachment cleanup & server scratch eviction', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('normalizeImageAttachments accepts mimeType and collectAttachmentPathsFromRecords traverses nested turn.toolMessages', () => {
        const normalized = normalizeImageAttachments([
            { path: '/user/images/_ai_attachments/cap1.jpg', mimeType: 'image/jpeg', name: 'cap1.jpg' },
            { path: '/user/images/_ai_attachments/cap2.png', mime: 'image/png' },
        ]);
        expect(normalized).toEqual([
            { path: '/user/images/_ai_attachments/cap1.jpg', name: 'cap1.jpg', mime: 'image/jpeg' },
            { path: '/user/images/_ai_attachments/cap2.png', mime: 'image/png' },
        ]);

        const turns = [
            {
                role: 'user',
                text: 'Check UI',
                attachments: [{ path: '/user/images/_ai_attachments/user_img.png', mime: 'image/png' }],
            },
            {
                role: 'ai',
                answer: 'Looks good.',
                toolMessages: [
                    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wb_app_capture', arguments: '{}' } }] },
                    {
                        role: 'tool',
                        tool_call_id: 'c1',
                        content: 'Captured 1280x720 JPEG.',
                        attachments: [{ path: '/user/images/_ai_attachments/capture_1.jpg', mimeType: 'image/jpeg' }],
                    },
                ],
            },
        ];

        const paths = collectAttachmentPathsFromRecords(turns);
        expect(paths).toEqual([
            '/user/images/_ai_attachments/user_img.png',
            '/user/images/_ai_attachments/capture_1.jpg',
        ]);
    });

    test('sessions.remove and sessions.removeMany delete wb_app_capture toolMessages attachments and call DELETE /api/ai/sessions/:id', async () => {
        const deletedAttachmentBatches = [];
        const deletedServerSessions = [];

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/images/delete-batch' && init.method === 'POST') {
                const body = JSON.parse(init.body);
                deletedAttachmentBatches.push(body.paths);
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') {
                deletedServerSessions.push(String(url));
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            return { ok: false, status: 404, text: async () => 'Not Found' };
        });

        const ctx = createMemoryGlobalCtx();
        const store = createSessionStore(ctx);

        const s1 = await store.create({
            kind: 'ask',
            title: 'Capture session 1',
            turns: [
                { role: 'user', text: 'Inspect', attachments: [{ path: '/user/images/_ai_attachments/u1.png', mime: 'image/png' }] },
                {
                    role: 'ai',
                    answer: 'Done',
                    toolMessages: [
                        { role: 'tool', tool_call_id: 't1', content: 'Captured.', attachments: [{ path: '/user/images/_ai_attachments/cap_s1.jpg', mimeType: 'image/jpeg' }] },
                    ],
                },
            ],
        }, { scope: 'global' });

        await store.remove(s1.id, { scope: 'global' });
        expect(deletedAttachmentBatches).toHaveLength(1);
        expect(deletedAttachmentBatches[0]).toEqual([
            '/user/images/_ai_attachments/u1.png',
            '/user/images/_ai_attachments/cap_s1.jpg',
        ]);
        expect(deletedServerSessions).toContain(`/api/ai/sessions/${encodeURIComponent(s1.id)}`);

        // removeMany across two sessions
        const s2 = await store.create({
            kind: 'ask',
            title: 'Capture session 2',
            turns: [
                {
                    role: 'ai',
                    answer: 'Done 2',
                    toolMessages: [
                        { role: 'tool', tool_call_id: 't2', content: 'Captured.', attachments: [{ path: '/user/images/_ai_attachments/cap_s2.jpg', mimeType: 'image/jpeg' }] },
                    ],
                },
            ],
        }, { scope: 'global' });
        const s3 = await store.create({
            kind: 'ask',
            title: 'Capture session 3',
            turns: [
                {
                    role: 'ai',
                    answer: 'Done 3',
                    toolMessages: [
                        { role: 'tool', tool_call_id: 't3', content: 'Captured.', attachments: [{ path: '/user/images/_ai_attachments/cap_s3.jpg', mimeType: 'image/jpeg' }] },
                    ],
                },
            ],
        }, { scope: 'global' });

        await store.removeMany([s2.id, s3.id], { scope: 'global' });
        expect(deletedAttachmentBatches).toHaveLength(2);
        expect([...deletedAttachmentBatches[1]].sort()).toEqual([
            '/user/images/_ai_attachments/cap_s2.jpg',
            '/user/images/_ai_attachments/cap_s3.jpg',
        ]);
        expect(deletedServerSessions).toContain(`/api/ai/sessions/${encodeURIComponent(s2.id)}`);
        expect(deletedServerSessions).toContain(`/api/ai/sessions/${encodeURIComponent(s3.id)}`);
    });

    test('runAsk hydrates wb_app_capture attachments on next round and deletes unpersisted capture paths if aborted before saving', async () => {
        const deletedBatches = [];
        const capturePath = '/user/images/_ai_attachments/cap_ephemeral.jpg';
        const controller = new AbortController();

        const fetchFn = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (url === '/api/ai/turns/begin') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            }
            if (url === '/api/ai/page/action') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        width: 1280,
                        height: 720,
                        summary: 'Captured 1280x720 JPEG.',
                        attachment: { path: capturePath, mimeType: 'image/jpeg', name: 'cap.jpg' },
                    }),
                };
            }
            if (url === '/api/ai/turns/finalize') {
                return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            }
            if (url === '/api/images/delete-batch' && init.method === 'POST') {
                deletedBatches.push(body.paths);
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            return { ok: false, status: 404, text: async () => 'Not Found' };
        });

        globalThis.fetch = fetchFn;
        const loadDataUrl = jest.fn(async () => 'data:image/jpeg;base64,RkFLRV9KUEVH');
        let round = 0;

        const request = jest.fn(async (outbound) => {
            round += 1;
            if (round === 1) {
                return {
                    text: '',
                    calls: [{ id: 'cap_call_1', name: 'wb_app_capture', args: { marks: true } }],
                };
            }
            // Verify round 2 received the hydrated image part on the tool message!
            const toolMsg = outbound.find(m => m.role === 'tool' && m.tool_call_id === 'cap_call_1');
            expect(toolMsg).toBeTruthy();
            expect(Array.isArray(toolMsg.content)).toBe(true);
            expect(toolMsg.content.some(p => p.type === 'image_url' && p.image_url?.url === 'data:image/jpeg;base64,RkFLRV9KUEVH')).toBe(true);
            // Now user clicks Stop before round 2 completes!
            controller.abort();
            throw new Error('Stopped');
        });

        let err = null;
        try {
            await runAsk({
                question: 'Screenshot the UI',
                sessionId: 'sess_cap_abort',
                turnId: 'turn_cap_abort',
                acceptsImages: true,
                signal: controller.signal,
                loadDataUrl,
                fetchFn,
                request,
                context: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }) },
            });
        } catch (e) {
            err = e;
        }

        expect(err).toBeTruthy();
        expect(loadDataUrl).toHaveBeenCalledWith(capturePath, expect.any(Object));
        // Aborted before persisting -> ephemeral capture path MUST be physically deleted via /api/images/delete-batch!
        expect(deletedBatches).toEqual([[capturePath]]);

        // Sanity check: standalone hydrateMessagesForLlm works on tool messages with mimeType
        const hydrated = await hydrateMessagesForLlm(
            [{ role: 'tool', tool_call_id: 'x1', content: 'ok', attachments: [{ path: capturePath, mimeType: 'image/jpeg' }] }],
            { loadDataUrl },
        );
        expect(hydrated[0].content).toEqual([
            { type: 'text', text: 'ok' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,RkFLRV9KUEVH' } },
        ]);
    });

    test('regenerate ("Answer again") walks past mid-turn compaction and deletes replaced wb_app_capture attachments', async () => {
        const deletedBatches = [];
        const oldCapturePath = '/user/images/_ai_attachments/cap_replaced.jpg';
        const keptUserPath = '/user/images/_ai_attachments/user_kept.png';

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (url === '/api/images/delete-batch' && init.method === 'POST') {
                deletedBatches.push(body.paths);
                return { ok: true, status: 200, json: async () => ({ deleted: body.paths, missing: [], failed: [] }) };
            }
            if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') {
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const ctx = createMemoryGlobalCtx();
        const store = createSessionStore(ctx);
        const created = await store.create({
            kind: 'ask',
            title: 'Regen capture cleanup',
            turns: [
                { role: 'user', text: 'Inspect UI', attachments: [{ path: keptUserPath, mime: 'image/png' }], at: 1 },
                { role: 'compaction', reason: 'auto', beforeTokens: 9000, afterTokens: 500, summaryText: 'Mid-turn summary', at: 2 },
                {
                    role: 'ai',
                    answer: 'First visual analysis',
                    toolMessages: [
                        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'wb_app_capture', arguments: '{}' } }] },
                        { role: 'tool', tool_call_id: 'c1', content: 'Captured.', attachments: [{ path: oldCapturePath, mime: 'image/jpeg' }] },
                    ],
                    at: 3,
                },
            ],
        }, { scope: 'global' });

        const app = {
            sessions: store,
            history: { list: () => [], subscribe: () => () => {} },
            snapshot: () => ({}),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            toast: jest.fn(),
            go: jest.fn(),
            saveSettings: jest.fn(),
            source: {
                getContext: () => ctx,
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                resolveAskBudget: () => ({ maxContext: 1000000, maxTokens: 65535, acceptsImages: false }),
                aiRequest: jest.fn(async () => ({ text: 'Regenerated fresh answer', calls: [] })),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();

        const selectEl = page.el.querySelector('.wb-chat-hist select');
        selectEl.value = created.id;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => page.el.textContent.includes('First visual analysis'));

        const regenBtn = [...page.el.querySelectorAll('.wb-msg-act')].find(b => b.textContent.includes('Answer again'));
        expect(regenBtn).toBeTruthy();
        regenBtn.click();

        await waitFor(() => page.el.textContent.includes('Regenerated fresh answer') && deletedBatches.length > 0);

        // Old AI capture screenshot was deleted; user's kept attachment was NOT deleted
        expect(deletedBatches).toEqual([[oldCapturePath]]);
        const reloaded = await store.get(created.id, { scope: 'global' });
        expect(reloaded.turns.map(t => t.role)).toEqual(['user', 'ai']);
        expect(reloaded.turns[0].attachments).toEqual([{ path: keptUserPath, mime: 'image/png' }]);
        expect(reloaded.turns[1].answer).toBe('Regenerated fresh answer');

        page.destroy();
    });
});
