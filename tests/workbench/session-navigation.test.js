/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { createAskPage } from '../../public/scripts/extensions/workbench/pages/ask.js';
import { createSessionStore, sessionBodyNamespace } from '../../public/scripts/extensions/workbench/model/sessions.js';

function createMemorySessionStore() {
    const map = new Map();
    return {
        list: jest.fn(async (kind = null) => [...map.values()].filter(s => !kind || s.kind === kind).sort((a, b) => b.updatedAt - a.updatedAt)),
        get: jest.fn(async (id) => {
            const s = map.get(id);
            return s ? JSON.parse(JSON.stringify(s)) : null;
        }),
        create: jest.fn(async (fields) => {
            const now = Date.now();
            const s = { id: `s_${map.size + 1}`, title: '', createdAt: now, updatedAt: now, turns: [], ...fields };
            map.set(s.id, JSON.parse(JSON.stringify(s)));
            return JSON.parse(JSON.stringify(s));
        }),
        update: jest.fn(async (id, patch) => {
            const cur = map.get(id);
            if (!cur) return null;
            const next = { ...cur, ...patch, updatedAt: Date.now() };
            map.set(id, JSON.parse(JSON.stringify(next)));
            return JSON.parse(JSON.stringify(next));
        }),
        remove: jest.fn(async (id) => { map.delete(id); }),
    };
}

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
});

function installFakeAiTurnFetch() {
    globalThis.fetch = jest.fn(async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
        if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
        if (url === '/api/ai/vfs/bash') return { ok: true, status: 200, json: async () => ({ exitCode: 0, stdout: 'req1\n', stderr: '', totalBytes: 5, totalLines: 1 }) };
        if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
}

describe('Ask page runId isolation across session switch & history cleanup', () => {
    let origFetch;
    beforeEach(() => {
        origFetch = globalThis.fetch;
        installFakeAiTurnFetch();
    });
    afterEach(() => {
        globalThis.fetch = origFetch;
    });

    test('switching sessions mid-flight isolates live progress/stop state by runId and omits failed turns from next history', async () => {
        const sessions = createMemorySessionStore();
        const sessionA = await sessions.create({ kind: 'ask', title: 'Session A', turns: [{ role: 'user', text: 'Old Q', at: 1 }, { role: 'ai', answer: 'Old A', at: 2 }] });
        const sessionB = await sessions.create({ kind: 'ask', title: 'Session B', turns: [{ role: 'user', text: 'B Q', at: 1 }, { role: 'ai', answer: 'B A', at: 2 }] });

        let resolveFirstRound;
        let resolveSecondRound;
        const aiRequests = [];

        const app = {
            sessions,
            snapshot: () => ({ chat: { chatId: 'c1', label: 'Chat 1', floors: 10 }, card: { name: 'Alice', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({
                ask: { sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true }, floors: 2, previewBeforeSend: false, redact: true },
            }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: {
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                askOverview: async () => ({ chat: 'Chat 1' }),
                askReaders: () => ({ wb_list_requests: async () => [{ id: 'req1' }] }),
                aiRequest: jest.fn(async (_role, { messages }) => {
                    aiRequests.push(JSON.parse(JSON.stringify(messages)));
                    if (aiRequests.length === 1) {
                        return new Promise((resolve) => { resolveFirstRound = resolve; });
                    }
                    if (aiRequests.length === 2) {
                        return new Promise((resolve) => { resolveSecondRound = resolve; });
                    }
                    return { text: 'Recovered answer', calls: [] };
                }),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        // Select Session A
        const selectEl = () => page.el.querySelector('select.wb-chat-hist');
        selectEl().value = sessionA.id;
        selectEl().dispatchEvent(new Event('change'));
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Old A');

        // Start a request in Session A
        const textarea = page.el.querySelector('textarea.wb-input');
        const sendBtn = page.el.querySelector('button.wb-send');
        textarea.value = 'Why did A fail?';
        sendBtn.click();
        await flushMicrotasks();

        // While Session A is in-flight, it shows Thinking/Stop and input is disabled
        expect(page.el.querySelector('.wb-reads.is-live')).not.toBeNull();
        expect(textarea.disabled).toBe(true);
        expect(sendBtn.disabled).toBe(true);

        // Switch to Session B mid-flight
        selectEl().value = sessionB.id;
        selectEl().dispatchEvent(new Event('change'));
        await flushMicrotasks();

        // Session B must NOT show Session A's live spinner/stop button and must allow composing
        expect(page.el.textContent).toContain('B A');
        expect(page.el.querySelector('.wb-reads.is-live')).toBeNull();
        expect(page.el.textContent).not.toContain('Stop answering');
        expect(textarea.disabled).toBe(false);
        expect(sendBtn.disabled).toBe(false);

        // Advance Session A to a tool step while user is viewing Session B
        resolveFirstRound({ text: '', calls: [{ id: 'c1', name: 'wb_bash', args: { command: 'ls /runtime/requests' } }] });
        await flushMicrotasks();

        // Session B must still NOT display Session A's step progress
        expect(page.el.querySelector('.wb-reads.is-live')).toBeNull();
        expect(page.el.textContent).not.toContain('Running Run command');

        // Switch back to Session A while still in flight -> live step IS shown for Session A
        selectEl().value = sessionA.id;
        selectEl().dispatchEvent(new Event('change'));
        await flushMicrotasks();
        expect(page.el.querySelector('.wb-reads.is-live')).not.toBeNull();
        expect(page.el.textContent).toContain('Run command');
        expect(textarea.disabled).toBe(true);

        // Switch to Session B again before completing Session A with an error
        selectEl().value = sessionB.id;
        selectEl().dispatchEvent(new Event('change'));
        await flushMicrotasks();
        textarea.value = 'Draft in B';

        resolveSecondRound(Promise.reject(new Error('Upstream 502')));
        await flushMicrotasks();
        await flushMicrotasks();

        // Session B remains undisturbed with its draft intact
        expect(page.el.textContent).toContain('B A');
        expect(textarea.value).toBe('Draft in B');

        // Switch back to Session A: failed turn error is recorded on Session A
        selectEl().value = sessionA.id;
        selectEl().dispatchEvent(new Event('change'));
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Upstream 502');

        // Ask a follow-up question in Session A: history preserves completed tool progress
        // from the failed turn without emitting any bare empty assistant message
        textarea.value = 'Follow-up after failure';
        sendBtn.click();
        await flushMicrotasks();
        await flushMicrotasks();

        const lastMessages = aiRequests[2];
        expect(lastMessages.some(m => m.role === 'assistant' && !m.tool_calls?.length && m.content === '')).toBe(false);
        expect(lastMessages.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.id === 'c1'))).toBe(true);
        expect(lastMessages.some(m => m.role === 'tool' && m.tool_call_id === 'c1')).toBe(true);
        expect(lastMessages.some(m => m.role === 'assistant' && m.content === 'Old A')).toBe(true);
    });

    test('switching away from a brand-new session while store.create is awaiting isolates views and keeps global Ask sessions across chat switches', async () => {
        const byScope = new Map();
        const keyOf = (scope) => {
            const kind = String(scope?.scope || 'global');
            if (kind === 'chat') {
                return scope?.target ? `chat:${scope.target.avatar_url}:${scope.target.file_name}` : 'chat:active';
            }
            if (kind === 'character') return `character:${scope?.avatar || ''}`;
            if (kind === 'preset') return `preset:${scope?.target?.name || ''}`;
            return 'global';
        };
        const ensureBucket = (scope) => {
            const k = keyOf(scope);
            if (!byScope.has(k)) byScope.set(k, []);
            return byScope.get(k);
        };

        let resolveCreate;
        let resolveAi;
        let activeChat = {
            chatId: 'chat1.jsonl',
            label: 'Chat 1',
            floors: 3,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat1.jsonl' },
        };

        const chat1Existing = { id: 's_c1_existing', kind: 'ask', title: 'Existing C1', createdAt: 1, updatedAt: 10, turns: [{ role: 'user', text: 'Existing Q', at: 1 }, { role: 'ai', answer: 'Existing A', at: 2 }] };
        const chat2Existing = { id: 's_c2_existing', kind: 'ask', title: 'Existing C2', createdAt: 1, updatedAt: 20, turns: [{ role: 'user', text: 'C2 Q', at: 1 }, { role: 'ai', answer: 'C2 A', at: 2 }] };
        byScope.set('chat:alice.png:chat1.jsonl', [chat1Existing]);
        byScope.set('chat:alice.png:chat2.jsonl', [chat2Existing]);

        const sessions = {
            list: jest.fn(async (kind = null, scope = {}) => ensureBucket(scope).filter(s => !kind || s.kind === kind).map(s => JSON.parse(JSON.stringify(s)))),
            get: jest.fn(async (id, scope = {}) => {
                const hit = ensureBucket(scope).find(s => s.id === id);
                return hit ? JSON.parse(JSON.stringify(hit)) : null;
            }),
            create: jest.fn(async (fields, scope = {}) => {
                const created = { id: 's_new_global', title: '', createdAt: 2, updatedAt: 30, turns: [], ...fields };
                await new Promise((r) => { resolveCreate = r; });
                ensureBucket(scope).unshift(JSON.parse(JSON.stringify(created)));
                return JSON.parse(JSON.stringify(created));
            }),
            update: jest.fn(async (id, patch, scope = {}) => {
                const list = ensureBucket(scope);
                const idx = list.findIndex(s => s.id === id);
                if (idx < 0) return null;
                const next = { ...list[idx], ...patch, updatedAt: Date.now() };
                list[idx] = JSON.parse(JSON.stringify(next));
                return JSON.parse(JSON.stringify(next));
            }),
        };

        const app = {
            sessions,
            snapshot: () => ({ chat: activeChat, card: { name: 'Alice', avatar: 'alice.png', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: { sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true }, floors: 2, previewBeforeSend: false, redact: true } }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: {
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                askOverview: async () => ({ chat: activeChat.label }),
                askReaders: () => ({}),
                aiRequest: jest.fn(async () => new Promise((r) => { resolveAi = r; })),
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        // Start a brand-new conversation (session === null) while on Chat 1; it persists to global scope
        const textarea = page.el.querySelector('textarea.wb-input');
        const sendBtn = page.el.querySelector('button.wb-send');
        textarea.value = 'New question on Chat 1';
        sendBtn.click();
        await flushMicrotasks();

        // While store.create is still awaiting, switch to legacy chat1Existing
        const sel = page.el.querySelector('select.wb-chat-hist');
        sel.value = chat1Existing.id;
        sel.dispatchEvent(new Event('change'));
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Existing A');

        // Resolve store.create: must NOT hijack the current view away from chat1Existing
        resolveCreate();
        await flushMicrotasks();
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Existing A');
        expect(page.el.querySelector('.wb-reads.is-live')).toBeNull();

        // Simulate Luker switching chats mid-flight (CHAT_CHANGED -> onSnapshot)
        activeChat = {
            chatId: 'chat2.jsonl',
            label: 'Chat 2',
            floors: 1,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat2.jsonl' },
        };
        page.onSnapshot();
        await flushMicrotasks();
        await flushMicrotasks();

        // Legacy Chat 1 session resets off view; dropdown now lists the new global session + legacy Chat 2 session (not legacy Chat 1)
        expect(page.el.textContent).not.toContain('Existing A');
        const optionsAfterSwitch = [...page.el.querySelectorAll('select.wb-chat-hist option')].map(o => o.value);
        expect(optionsAfterSwitch).toContain('s_new_global');
        expect(optionsAfterSwitch).toContain('s_c2_existing');
        expect(optionsAfterSwitch).not.toContain('s_c1_existing');

        // Complete the in-flight AI request: persists to global bucket and does not hijack the empty view
        resolveAi({ text: 'Answer saved globally', calls: [] });
        await flushMicrotasks();
        await flushMicrotasks();

        const globalStored = (byScope.get('global') || []).find(s => s.id === 's_new_global');
        expect(globalStored?.turns?.at(-1)?.answer).toBe('Answer saved globally');
        expect((byScope.get('chat:alice.png:chat1.jsonl') || []).some(s => s.id === 's_new_global')).toBe(false);
        expect((byScope.get('chat:alice.png:chat2.jsonl') || []).some(s => s.id === 's_new_global')).toBe(false);
        expect(page.el.textContent).not.toContain('Answer saved globally');
    });

    test('syncScopeChange clears stale recentSessions before refreshRecent resolves', async () => {
        let activeChat = {
            chatId: 'chat1.jsonl',
            label: 'Chat 1',
            floors: 1,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat1.jsonl' },
        };
        let resolveChat2List;
        const sessions = {
            list: jest.fn(async (_kind, scope) => {
                if (scope?.target?.file_name === 'chat1.jsonl') {
                    return [{ id: 's_c1', kind: 'ask', title: 'Chat 1 Session', updatedAt: Date.now(), turns: [] }];
                }
                if (scope?.target?.file_name === 'chat2.jsonl') {
                    return new Promise((resolve) => { resolveChat2List = resolve; });
                }
                return [];
            }),
            get: jest.fn(async () => null),
        };
        const app = {
            sessions,
            snapshot: () => ({ chat: activeChat, card: { name: 'Alice', avatar: 'alice.png', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: { sources: {} } }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: { listRequests: async () => [], frontendLogCount: async () => 0, debugLoggingOn: () => true },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        expect(page.el.querySelector('select.wb-chat-hist')).not.toBeNull();
        expect(page.el.textContent).toContain('Chat 1 Session');

        // Switch chat while store.list for Chat 2 is still pending
        activeChat = {
            chatId: 'chat2.jsonl',
            label: 'Chat 2',
            floors: 1,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat2.jsonl' },
        };
        page.onSnapshot();

        // Stale Chat 1 dropdown options must be cleared immediately before refreshRecent settles
        expect(page.el.querySelector('select.wb-chat-hist')).toBeNull();

        resolveChat2List([{ id: 's_c2', kind: 'ask', title: 'Chat 2 Session', updatedAt: Date.now(), turns: [] }]);
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Chat 2 Session');
    });

    test('regenerate aborts without overwriting session or calling send if user switches sessions while store.update is pending', async () => {
        const sessions = createMemorySessionStore();
        const sessionA = await sessions.create({
            kind: 'ask',
            title: 'Session A',
            turns: [{ role: 'user', text: 'Question A', at: 1 }, { role: 'ai', answer: 'Answer A', at: 2 }],
        });
        const sessionB = await sessions.create({
            kind: 'ask',
            title: 'Session B',
            turns: [{ role: 'user', text: 'Question B', at: 1 }, { role: 'ai', answer: 'Answer B', at: 2 }],
        });

        let resolveUpdate;
        const origUpdate = sessions.update;
        sessions.update = jest.fn(async (id, patch, scope) => {
            if (id === sessionA.id) {
                await new Promise((r) => { resolveUpdate = r; });
            }
            return origUpdate(id, patch, scope);
        });

        const aiRequest = jest.fn(async () => ({ text: 'New', calls: [] }));
        const app = {
            sessions,
            snapshot: () => ({ chat: { chatId: 'c1', label: 'Chat 1', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: { sources: {}, previewBeforeSend: false, redact: true } }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: {
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                askOverview: async () => ({ chat: 'Chat 1' }),
                askReaders: () => ({}),
                aiRequest,
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        // Select Session A
        const sel = page.el.querySelector('select.wb-chat-hist');
        sel.value = sessionA.id;
        sel.dispatchEvent(new Event('change'));
        await flushMicrotasks();

        // Click "Answer again" on Session A
        const regenBtn = [...page.el.querySelectorAll('.wb-msg-acts button')].find(b => b.textContent.includes('Answer again'));
        expect(regenBtn).toBeDefined();
        regenBtn.click();
        await flushMicrotasks();

        // Switch to Session B while store.update is pending and type a draft
        sel.value = sessionB.id;
        sel.dispatchEvent(new Event('change'));
        await flushMicrotasks();
        const textarea = page.el.querySelector('textarea.wb-input');
        textarea.value = 'Draft in B';

        resolveUpdate();
        await flushMicrotasks();
        await flushMicrotasks();

        // Must remain on Session B, preserve draft, and NOT call aiRequest
        expect(page.el.textContent).toContain('Answer B');
        expect(textarea.value).toBe('Draft in B');
        expect(aiRequest).not.toHaveBeenCalled();
    });

    test('hidden Ask page skips session reads on onSnapshot and awaits store.get() for lightweight index summaries', async () => {
        let activeChat = {
            chatId: 'chat1.jsonl',
            label: 'Chat 1',
            floors: 1,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat1.jsonl' },
        };
        let resolveGet;
        const sessions = {
            list: jest.fn(async () => [{ id: 's_summary', kind: 'ask', title: 'Summary Only', updatedAt: Date.now(), pendingCount: 0 }]),
            get: jest.fn(async () => new Promise((r) => { resolveGet = r; })),
        };
        const app = {
            sessions,
            isOpen: () => false,
            snapshot: () => ({ chat: activeChat, card: { name: 'Alice', avatar: 'alice.png', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: { sources: {} } }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: { listRequests: async () => [], frontendLogCount: async () => 0, debugLoggingOn: () => true },
        };

        const page = createAskPage(app);
        // Not connected & workbench collapsed -> scope change onSnapshot must NOT read sessions
        activeChat = {
            chatId: 'chat2.jsonl',
            label: 'Chat 2',
            floors: 2,
            target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat2.jsonl' },
        };
        page.onSnapshot();
        await flushMicrotasks();
        expect(sessions.list).not.toHaveBeenCalled();

        // Mount and open -> reads lightweight summary list across active context buckets, then selecting awaits full body from store.get()
        app.isOpen = () => true;
        document.body.appendChild(page.el);
        await page.show();
        expect(sessions.list).toHaveBeenCalledWith(null, expect.objectContaining({ scope: 'chat' }));

        const sel = page.el.querySelector('select.wb-chat-hist');
        sel.value = 's_summary';
        sel.dispatchEvent(new Event('change'));
        expect(sessions.get).toHaveBeenCalledWith('s_summary', expect.any(Object));

        resolveGet({
            id: 's_summary',
            kind: 'ask',
            title: 'Summary Only',
            turns: [{ role: 'user', text: 'Full Q', at: 1 }, { role: 'ai', answer: 'Full lazy-loaded answer', at: 2 }],
        });
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Full lazy-loaded answer');
    });

    test('Ask page deletes currently selected session after confirmation and leaves it intact on cancel', async () => {
        const sessions = createMemorySessionStore();
        const sessionA = await sessions.create({
            kind: 'ask',
            title: 'Session A',
            turns: [{ role: 'user', text: 'QA', at: 1 }, { role: 'ai', answer: 'Answer A', at: 2 }],
        });
        const sessionB = await sessions.create({
            kind: 'ask',
            title: 'Session B',
            turns: [{ role: 'user', text: 'QB', at: 1 }, { role: 'ai', answer: 'Answer B', at: 2 }],
        });

        const app = {
            sessions,
            layer: document.body,
            snapshot: () => ({ chat: { chatId: 'c1', label: 'Chat 1', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: { sources: {} } }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: { listRequests: async () => [], frontendLogCount: async () => 0, debugLoggingOn: () => true },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        // No session selected -> delete button is absent
        expect(page.el.querySelector('.wb-chat-del')).toBeNull();

        // Select Session A -> delete button appears
        const sel = page.el.querySelector('select.wb-chat-hist');
        sel.value = sessionA.id;
        sel.dispatchEvent(new Event('change'));
        await flushMicrotasks();
        const delBtn = page.el.querySelector('.wb-chat-del');
        expect(delBtn).not.toBeNull();

        // Cancel confirmation -> keeps Session A
        delBtn.click();
        await flushMicrotasks();
        document.body.querySelector('.lw-dialog-foot .lw-btn.is-ghost').click();
        await flushMicrotasks();
        expect(sessions.remove).not.toHaveBeenCalled();
        expect(page.el.textContent).toContain('Answer A');

        // Confirm deletion -> removes Session A, resets body, preserves Session B in dropdown
        page.el.querySelector('.wb-chat-del').click();
        await flushMicrotasks();
        document.body.querySelector('.lw-dialog-foot .lw-btn.is-danger').click();
        await flushMicrotasks();
        await flushMicrotasks();

        expect(sessions.remove).toHaveBeenCalledWith(sessionA.id, expect.any(Object));
        expect(page.el.querySelector('.wb-chat-del')).toBeNull();
        expect(page.el.textContent).not.toContain('Answer A');
        const remainingOptions = [...page.el.querySelectorAll('select.wb-chat-hist option')].map(o => o.value);
        expect(remainingOptions).not.toContain(sessionA.id);
        expect(remainingOptions).toContain(sessionB.id);
    });

    test('Ask page lists, renders, follows up on, and deletes real multi-bucket legacy iterate sessions (character/preset/chat/global)', async () => {
        const buckets = {
            global: new Map(),
            character: new Map(),
            preset: new Map(),
            chat: new Map(),
        };
        const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
        const runUpdate = async (map, key, updater) => {
            const base = map.has(key) ? clone(map.get(key)) : {};
            const next = await updater(base);
            if (next == null) return { ok: true, state: base, updated: false };
            map.set(key, clone(next));
            return { ok: true, state: clone(next), updated: true };
        };
        const chatTarget = { is_group: false, avatar_url: 'alice.png', file_name: 'chat1.jsonl' };
        const presetRef = { collection: 'openai', name: 'StoryPreset', origin: { kind: 'global' } };
        const fakeCtx = {
            characters: [{ avatar: 'alice.png', name: 'Alice', chat: 'chat1.jsonl' }],
            characterId: 0,
            getCurrentChatId: () => 'chat1.jsonl',
            resolveChatStateTarget: () => clone(chatTarget),
            getRequestHeaders: () => ({}),
            getGlobalState: jest.fn(async (ns) => ({ ok: true, state: clone(buckets.global.get(ns) ?? null) })),
            updateGlobalState: jest.fn(async (ns, u) => runUpdate(buckets.global, ns, u)),
            deleteGlobalState: jest.fn(async (ns) => { buckets.global.delete(ns); return { ok: true }; }),
            getCharacterState: jest.fn(async (av, ns) => ({ ok: true, state: clone(buckets.character.get(`${av}::${ns}`) ?? null) })),
            updateCharacterState: jest.fn(async (av, ns, u) => runUpdate(buckets.character, `${av}::${ns}`, u)),
            deleteCharacterState: jest.fn(async (av, ns) => { buckets.character.delete(`${av}::${ns}`); return { ok: true }; }),
            getChatState: jest.fn(async (ns, opts = {}) => ({ ok: true, state: clone(buckets.chat.get(`${JSON.stringify(opts?.target || 'active')}::${ns}`) ?? null) })),
            updateChatState: jest.fn(async (ns, u, opts = {}) => runUpdate(buckets.chat, `${JSON.stringify(opts?.target || 'active')}::${ns}`, u)),
            deleteChatState: jest.fn(async (ns, opts = {}) => { buckets.chat.delete(`${JSON.stringify(opts?.target || 'active')}::${ns}`); return { ok: true }; }),
            presets: {
                getSelected: () => clone(presetRef),
                state: {
                    get: jest.fn(async (ns, opts = {}) => ({ ok: true, state: clone(buckets.preset.get(`${JSON.stringify(opts?.target || 'sel')}::${ns}`) ?? null) })),
                    update: jest.fn(async (ns, u, opts = {}) => runUpdate(buckets.preset, `${JSON.stringify(opts?.target || 'sel')}::${ns}`, u)),
                    delete: jest.fn(async (ns, opts = {}) => { buckets.preset.delete(`${JSON.stringify(opts?.target || 'sel')}::${ns}`); return { ok: true }; }),
                },
            },
        };

        const deletedAttachments = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (String(url).startsWith('/user/images/_ai_attachments/') && (!init.method || init.method === 'GET')) {
                return {
                    ok: true,
                    status: 200,
                    blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
                };
            }
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ ok: true }) };
            if (String(url).includes('/api/images/delete') || String(url).includes('/api/files/delete')) {
                if (body?.path) deletedAttachments.push(body.path);
                if (Array.isArray(body?.paths)) deletedAttachments.push(...body.paths);
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => fakeCtx };
        try {
            const sessions = createSessionStore(() => fakeCtx);
            const chatAsk = await sessions.create({
                kind: 'ask',
                title: 'Chat Ask',
                turns: [{ role: 'user', text: 'Hi', at: 1 }, { role: 'ai', answer: 'Hello', at: 2 }],
            }, { scope: 'chat', target: chatTarget });
            const charIter = await sessions.create({
                kind: 'iterate',
                ws: 'card',
                title: 'Card Legacy Iter',
                turns: [
                    { role: 'user', text: 'SECRET_HIDDEN_SEED', hidden: true, at: 1 },
                    {
                        role: 'user',
                        text: 'Polish Alice card',
                        attachments: [{ path: '/user/images/_ai_attachments/card_turn.png', mime: 'image/png' }],
                        at: 2,
                    },
                    {
                        role: 'ai',
                        text: 'Legacy iterate reply body from character bucket',
                        reads: 3,
                        edits: 1,
                        failed: 0,
                        at: 3,
                    },
                ],
                messages: [
                    {
                        role: 'user',
                        content: 'Polish Alice card',
                        attachments: [{ path: '/user/images/_ai_attachments/card_msg.png', mime: 'image/png' }],
                    },
                ],
            }, { scope: 'character', avatar: 'alice.png' });
            const presetIter = await sessions.create({
                kind: 'iterate',
                ws: 'preset',
                title: 'Preset Legacy Iter',
                turns: [
                    { role: 'user', text: 'Fix preset', at: 1 },
                    { role: 'ai', text: 'Preset reply', reads: 2, at: 2 },
                ],
            }, { scope: 'preset', target: presetRef });
            const globalIter = await sessions.create({
                kind: 'iterate',
                ws: 'orch',
                title: 'Global Legacy Iter',
                turns: [
                    { role: 'user', text: 'Fix orch', at: 1 },
                    { role: 'ai', text: 'Global reply', reads: 1, at: 2 },
                ],
            }, { scope: 'global' });
            const globalAsk = await sessions.create({
                kind: 'ask',
                title: 'Global Ask',
                turns: [
                    { role: 'user', text: 'Global Q', at: 1 },
                    { role: 'ai', answer: 'Global ask reply', at: 2 },
                ],
            }, { scope: 'global' });

            const sentMessages = [];
            const app = {
                sessions,
                layer: document.body,
                snapshot: () => ({
                    chat: { chatId: 'chat1.jsonl', label: 'Chat 1', floors: 5, target: chatTarget, character: { avatar: 'alice.png', name: 'Alice' } },
                    card: { name: 'Alice', avatar: 'alice.png', books: [] },
                    preset: { name: 'StoryPreset', ref: presetRef },
                    connection: 'OpenAI',
                }),
                settings: () => ({ ask: {} }),
                suggestions: () => [],
                saveSettings: jest.fn(),
                go: jest.fn(),
                toast: jest.fn(),
                source: {
                    getContext: () => fakeCtx,
                    listRequests: async () => [],
                    frontendLogCount: async () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: jest.fn(async (_role, { messages }) => {
                        sentMessages.push(JSON.parse(JSON.stringify(messages)));
                        return { text: 'Follow-up answer on legacy session', calls: [] };
                    }),
                },
            };

            const page = createAskPage(app);
            document.body.appendChild(page.el);
            await page.show();
            await flushMicrotasks();

            // 1. All 4 buckets (including global ask + legacy chat ask + legacy iterate buckets) appear in the history dropdown while chat is open
            const optionIds = [...page.el.querySelectorAll('select.wb-chat-hist option')].map(o => o.value);
            expect(optionIds).toContain(globalAsk.id);
            expect(optionIds).toContain(chatAsk.id);
            expect(optionIds).toContain(charIter.id);
            expect(optionIds).toContain(presetIter.id);
            expect(optionIds).toContain(globalIter.id);

            // 2. Selecting the character-bucket legacy iterate session renders cleanly (no TypeError on reads:3, hides hidden:true seed, displays t.text)
            const sel = page.el.querySelector('select.wb-chat-hist');
            sel.value = charIter.id;
            sel.dispatchEvent(new Event('change'));
            await flushMicrotasks();

            expect(page.el.textContent).not.toContain('SECRET_HIDDEN_SEED');
            expect(page.el.textContent).toContain('Polish Alice card');
            expect(page.el.textContent).toContain('Legacy iterate reply body from character bucket');

            // 3. Follow-up sends legacy t.text in outbound history and saves back into the character bucket
            const textarea = page.el.querySelector('textarea.wb-input');
            const sendBtn = page.el.querySelector('button.wb-send');
            textarea.value = 'Can you also tighten the first message?';
            sendBtn.click();
            await new Promise(r => setTimeout(r, 30));

            expect(sentMessages).toHaveLength(1);
            expect(sentMessages[0].some(m => m.role === 'assistant' && m.content === 'Legacy iterate reply body from character bucket')).toBe(true);
            const savedInCharBucket = buckets.character.get(`alice.png::${sessionBodyNamespace(charIter.id)}`);
            expect(savedInCharBucket.turns.some(t => t.answer === 'Follow-up answer on legacy session')).toBe(true);
            expect(buckets.chat.has(`${JSON.stringify(chatTarget)}::${sessionBodyNamespace(charIter.id)}`)).toBe(false);

            // 4. Deleting the legacy iterate session routes back to its character bucket and cleans up attachments from turns + messages
            page.el.querySelector('.wb-chat-del').click();
            await flushMicrotasks();
            document.body.querySelector('.lw-dialog-foot .lw-btn.is-danger').click();
            await new Promise(r => setTimeout(r, 30));

            expect(buckets.character.has(`alice.png::${sessionBodyNamespace(charIter.id)}`)).toBe(false);
            expect(deletedAttachments.sort()).toEqual([
                '/user/images/_ai_attachments/card_msg.png',
                '/user/images/_ai_attachments/card_turn.png',
            ]);
            page.destroy();
        } finally {
            if (prevLuker === undefined) delete globalThis.Luker;
            else globalThis.Luker = prevLuker;
        }
    });

    test('forking (Branch from here / Edit and ask) a character-bucket legacy iterate session writes the new ask branch into global scope, stays visible after refreshRecent, supports follow-up, and reclaims cloned attachments on delete', async () => {
        const buckets = {
            global: new Map(),
            character: new Map(),
            preset: new Map(),
            chat: new Map(),
        };
        const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
        const runUpdate = async (map, key, updater) => {
            const base = map.has(key) ? clone(map.get(key)) : {};
            const next = await updater(base);
            if (next == null) return { ok: true, state: base, updated: false };
            map.set(key, clone(next));
            return { ok: true, state: clone(next), updated: true };
        };
        const chatTarget = { is_group: false, avatar_url: 'alice.png', file_name: 'chat1.jsonl' };
        const presetRef = { collection: 'openai', name: 'StoryPreset', origin: { kind: 'global' } };
        const fakeCtx = {
            characters: [{ avatar: 'alice.png', name: 'Alice', chat: 'chat1.jsonl' }],
            characterId: 0,
            getCurrentChatId: () => 'chat1.jsonl',
            resolveChatStateTarget: () => clone(chatTarget),
            getRequestHeaders: () => ({}),
            getGlobalState: jest.fn(async (ns) => ({ ok: true, state: clone(buckets.global.get(ns) ?? null) })),
            updateGlobalState: jest.fn(async (ns, u) => runUpdate(buckets.global, ns, u)),
            deleteGlobalState: jest.fn(async (ns) => { buckets.global.delete(ns); return { ok: true }; }),
            getCharacterState: jest.fn(async (av, ns) => ({ ok: true, state: clone(buckets.character.get(`${av}::${ns}`) ?? null) })),
            updateCharacterState: jest.fn(async (av, ns, u) => runUpdate(buckets.character, `${av}::${ns}`, u)),
            deleteCharacterState: jest.fn(async (av, ns) => { buckets.character.delete(`${av}::${ns}`); return { ok: true }; }),
            getChatState: jest.fn(async (ns, opts = {}) => ({ ok: true, state: clone(buckets.chat.get(`${JSON.stringify(opts?.target || 'active')}::${ns}`) ?? null) })),
            updateChatState: jest.fn(async (ns, u, opts = {}) => runUpdate(buckets.chat, `${JSON.stringify(opts?.target || 'active')}::${ns}`, u)),
            deleteChatState: jest.fn(async (ns, opts = {}) => { buckets.chat.delete(`${JSON.stringify(opts?.target || 'active')}::${ns}`); return { ok: true }; }),
            presets: {
                getSelected: () => clone(presetRef),
                state: {
                    get: jest.fn(async (ns, opts = {}) => ({ ok: true, state: clone(buckets.preset.get(`${JSON.stringify(opts?.target || 'sel')}::${ns}`) ?? null) })),
                    update: jest.fn(async (ns, u, opts = {}) => runUpdate(buckets.preset, `${JSON.stringify(opts?.target || 'sel')}::${ns}`, u)),
                    delete: jest.fn(async (ns, opts = {}) => { buckets.preset.delete(`${JSON.stringify(opts?.target || 'sel')}::${ns}`); return { ok: true }; }),
                },
            },
        };

        let copySeq = 0;
        const copiedAttachments = [];
        const deletedAttachments = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (String(url).startsWith('/user/images/_ai_attachments/') && (!init.method || init.method === 'GET')) {
                return {
                    ok: true,
                    status: 200,
                    blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
                };
            }
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/images/copy') {
                const copies = {};
                for (const src of body?.paths || []) {
                    copySeq += 1;
                    const dst = `/user/images/_ai_attachments/fork_copy_${copySeq}.png`;
                    copies[src] = dst;
                    copiedAttachments.push(dst);
                }
                return { ok: true, status: 200, json: async () => ({ copies }) };
            }
            if (url === '/api/images/delete-batch' || String(url).includes('/api/images/delete')) {
                if (body?.path) deletedAttachments.push(body.path);
                if (Array.isArray(body?.paths)) deletedAttachments.push(...body.paths);
                return { ok: true, status: 200, json: async () => ({ deleted: body?.paths || [], missing: [], failed: [] }) };
            }
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            if (String(url).startsWith('/api/ai/sessions/') && init.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ ok: true }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });

        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => fakeCtx };
        try {
            const sessions = createSessionStore(() => fakeCtx);
            const charIter = await sessions.create({
                kind: 'iterate',
                ws: 'card',
                title: 'Card Legacy Iter',
                turns: [
                    {
                        role: 'user',
                        text: 'Polish Alice greeting',
                        attachments: [{ path: '/user/images/_ai_attachments/orig_iter.png', mime: 'image/png' }],
                        at: 1,
                    },
                    {
                        role: 'ai',
                        text: 'Original character-bucket iterate answer',
                        reads: 2,
                        at: 2,
                    },
                ],
            }, { scope: 'character', avatar: 'alice.png' });

            const sentMessages = [];
            const app = {
                sessions,
                layer: document.body,
                snapshot: () => ({
                    chat: { chatId: 'chat1.jsonl', label: 'Chat 1', floors: 5, target: chatTarget, character: { avatar: 'alice.png', name: 'Alice' } },
                    card: { name: 'Alice', avatar: 'alice.png', books: [] },
                    preset: { name: 'StoryPreset', ref: presetRef },
                    connection: 'OpenAI',
                }),
                settings: () => ({ ask: {} }),
                suggestions: () => [],
                saveSettings: jest.fn(),
                go: jest.fn(),
                toast: jest.fn(),
                source: {
                    getContext: () => fakeCtx,
                    listRequests: async () => [],
                    frontendLogCount: async () => 0,
                    debugLoggingOn: () => true,
                    aiRequest: jest.fn(async (_role, { messages }) => {
                        sentMessages.push(JSON.parse(JSON.stringify(messages)));
                        return { text: 'Reply on forked ask branch', calls: [] };
                    }),
                },
            };

            const page = createAskPage(app);
            document.body.appendChild(page.el);
            await page.show();
            await flushMicrotasks();

            // Select the character-bucket legacy iterate session
            const selectEl = () => page.el.querySelector('select.wb-chat-hist');
            selectEl().value = charIter.id;
            selectEl().dispatchEvent(new Event('change'));
            await flushMicrotasks();
            expect(page.el.textContent).toContain('Original character-bucket iterate answer');

            // Click "Branch from here" on the AI reply
            const branchBtn = [...page.el.querySelectorAll('.wb-msg-acts button')]
                .find(b => b.textContent.includes('Branch from here') || b.getAttribute('aria-label') === 'Branch from here' || b.title.includes('Copy up to this message'));
            expect(branchBtn).toBeDefined();
            branchBtn.click();
            await new Promise(r => setTimeout(r, 30));

            // 1. Cloned attachment was created, and the new ask branch lives in global scope (never stranded in character or chat bucket)
            expect(copiedAttachments).toEqual(['/user/images/_ai_attachments/fork_copy_1.png']);
            const branchedId = selectEl().value;
            expect(branchedId).toBeTruthy();
            expect(branchedId).not.toBe(charIter.id);

            const optionValuesAfterFork = [...selectEl().querySelectorAll('option')].map(o => o.value);
            expect(optionValuesAfterFork).toContain(branchedId);
            expect(optionValuesAfterFork).toContain(charIter.id);

            expect(buckets.character.has(`alice.png::${sessionBodyNamespace(branchedId)}`)).toBe(false);
            expect(buckets.chat.has(`${JSON.stringify(chatTarget)}::${sessionBodyNamespace(branchedId)}`)).toBe(false);
            const globalBodyKey = sessionBodyNamespace(branchedId);
            expect(buckets.global.has(globalBodyKey)).toBe(true);
            expect(buckets.global.get(globalBodyKey).kind).toBe('ask');
            expect(buckets.global.get(globalBodyKey).turns[0].attachments[0].path).toBe('/user/images/_ai_attachments/fork_copy_1.png');

            // 2. Follow-up question on the forked branch succeeds and persists to global bucket
            const textarea = page.el.querySelector('textarea.wb-input');
            const sendBtn = page.el.querySelector('button.wb-send');
            textarea.value = 'Continue in new global branch';
            sendBtn.click();
            await new Promise(r => setTimeout(r, 30));

            expect(sentMessages).toHaveLength(1);
            expect(sentMessages[0].some(m => m.role === 'assistant' && m.content === 'Original character-bucket iterate answer')).toBe(true);
            expect(buckets.global.get(globalBodyKey).turns.some(t => t.answer === 'Reply on forked ask branch')).toBe(true);

            // Both branch and original remain visible in dropdown after follow-up refreshRecent()
            const optionValuesAfterFollowUp = [...selectEl().querySelectorAll('option')].map(o => o.value);
            expect(optionValuesAfterFollowUp).toContain(branchedId);
            expect(optionValuesAfterFollowUp).toContain(charIter.id);

            // 3. Deleting the forked branch deletes it from global bucket and reclaims its cloned attachment, leaving original iterate session & attachment untouched
            page.el.querySelector('.wb-chat-del').click();
            await flushMicrotasks();
            document.body.querySelector('.lw-dialog-foot .lw-btn.is-danger').click();
            await new Promise(r => setTimeout(r, 30));

            expect(buckets.global.has(globalBodyKey)).toBe(false);
            expect(deletedAttachments).toEqual(['/user/images/_ai_attachments/fork_copy_1.png']);
            expect(buckets.character.has(`alice.png::${sessionBodyNamespace(charIter.id)}`)).toBe(true);

            page.destroy();
        } finally {
            if (prevLuker === undefined) delete globalThis.Luker;
            else globalThis.Luker = prevLuker;
        }
    });

    test('Ask page show() keeps global sessions across chat changes while resetting out-of-context legacy chat sessions', async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/ai/turns/begin') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId }) };
            if (url === '/api/ai/turns/finalize') return { ok: true, status: 200, json: async () => ({ ok: true, turnId: body.turnId, changes: [] }) };
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });
        try {
            const flush = async () => {
                for (let i = 0; i < 6; i++) await Promise.resolve();
                await new Promise((r) => setTimeout(r, 10));
            };
            let activeAvatar = 'alice.png';
            let activeChatFile = 'alice-chat-1';
            const byScope = new Map();
            const scopeKeyOf = (opts) => JSON.stringify(opts || {});

            const legacyAliceChatScope = {
                scope: 'chat',
                target: { is_group: false, avatar_url: 'alice.png', file_name: 'alice-chat-1' },
            };
            byScope.set(scopeKeyOf(legacyAliceChatScope), [{
                id: 'legacy_alice_chat_sess',
                kind: 'ask',
                title: 'Legacy Alice Chat Session',
                updatedAt: 50,
                turns: [
                    { role: 'user', text: 'Legacy chat Q', at: 1 },
                    { role: 'ai', answer: 'Legacy reply bound to Alice chat', at: 2 },
                ],
            }]);

            const page = createAskPage({
                sessions: {
                    list: jest.fn(async (_kind, opts) => (byScope.get(scopeKeyOf(opts)) || []).map(s => JSON.parse(JSON.stringify(s)))),
                    get: jest.fn(async (id, opts) => {
                        const found = (byScope.get(scopeKeyOf(opts)) || []).find(s => s.id === id);
                        return found ? JSON.parse(JSON.stringify(found)) : null;
                    }),
                    create: jest.fn(async (fields, opts) => {
                        const k = scopeKeyOf(opts);
                        const arr = byScope.get(k) || [];
                        const created = { id: `ask_${arr.length + 1}_${activeAvatar}`, turns: [], updatedAt: Date.now(), ...JSON.parse(JSON.stringify(fields)) };
                        arr.push(created);
                        byScope.set(k, arr);
                        return JSON.parse(JSON.stringify(created));
                    }),
                    update: jest.fn(async (id, patch, opts) => {
                        const k = scopeKeyOf(opts);
                        const arr = byScope.get(k) || [];
                        const idx = arr.findIndex(s => s.id === id);
                        if (idx < 0) return null;
                        arr[idx] = { ...arr[idx], ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
                        return JSON.parse(JSON.stringify(arr[idx]));
                    }),
                },
                source: {
                    listRequests: async () => [],
                    frontendLogCount: () => 0,
                    debugLoggingOn: () => true,
                    askOverview: async () => ({ text: 'overview', lines: [] }),
                    chatMessages: () => [],
                    askReaders: () => ({}),
                    aiRequest: jest.fn(async () => ({
                        text: `Answer for ${activeAvatar}`,
                        calls: [],
                    })),
                },
                snapshot: () => ({
                    chat: {
                        chatId: activeChatFile,
                        label: activeAvatar,
                        floors: 2,
                        character: { avatar: activeAvatar, name: activeAvatar },
                        target: { is_group: false, avatar_url: activeAvatar, file_name: activeChatFile },
                    },
                    card: { avatar: activeAvatar, name: activeAvatar },
                }),
                settings: () => ({ ask: { sources: { inspector: true, frontLogs: true, serverLogs: true, content: true, plugins: true }, floors: 2, redact: true } }),
                saveSettings: () => {},
                isOpen: () => true,
                uiMode: () => 'advanced',
                askProviders: () => [],
                iterateTargets: () => [],
                suggestions: () => [],
                go: () => {},
                open: () => {},
                toast: () => {},
            });
            document.body.appendChild(page.el);

            // 1. New global Ask session stays active when switching character/chat while hidden
            await page.show({});
            await flush();
            page.el.querySelector('textarea.wb-input').value = 'Question on Alice';
            page.el.querySelector('button.wb-send').click();
            await flush();
            expect(page.el.textContent).toContain('Answer for alice.png');

            activeAvatar = 'bob.png';
            activeChatFile = 'bob-chat-1';
            await page.show({});
            await flush();
            expect(page.el.textContent).toContain('Answer for alice.png');

            // 2. Selecting a legacy chat-scoped session and switching chats resets it once out of context
            activeAvatar = 'alice.png';
            activeChatFile = 'alice-chat-1';
            await page.show({});
            await flush();
            const sel = page.el.querySelector('select.wb-chat-hist');
            sel.value = 'legacy_alice_chat_sess';
            sel.dispatchEvent(new Event('change'));
            await flush();
            expect(page.el.textContent).toContain('Legacy reply bound to Alice chat');

            activeAvatar = 'bob.png';
            activeChatFile = 'bob-chat-1';
            await page.show({});
            await flush();
            expect(page.el.textContent).not.toContain('Legacy reply bound to Alice chat');

            page.destroy();
        } finally {
            globalThis.fetch = origFetch;
        }
    });

    test('rapid double-click on Edit locks fork creation so subsequent send clears the input and renders in the message list', async () => {
        const sessions = createMemorySessionStore();
        const baseSession = await sessions.create({
            kind: 'ask',
            title: 'Initial Q',
            turns: [
                { role: 'user', text: 'Initial Q', at: 1 },
                { role: 'ai', answer: 'Initial A', at: 2 },
            ],
        });

        let createCount = 0;
        let resolveForkCreate;
        const origCreate = sessions.create;
        sessions.create = jest.fn(async (fields, scope) => {
            createCount += 1;
            await new Promise((r) => { resolveForkCreate = r; });
            return origCreate(fields, scope);
        });

        let resolveAi;
        const aiRequest = jest.fn(async () => new Promise((r) => { resolveAi = r; }));
        const app = {
            sessions,
            snapshot: () => ({ chat: { chatId: 'c1', label: 'Chat 1', floors: 2 }, card: { name: 'Alice', books: [] }, preset: { name: 'P1' }, connection: 'OpenAI' }),
            settings: () => ({ ask: {} }),
            suggestions: () => [],
            saveSettings: jest.fn(),
            go: jest.fn(),
            toast: jest.fn(),
            source: {
                listRequests: async () => [],
                frontendLogCount: async () => 0,
                debugLoggingOn: () => true,
                aiRequest,
            },
        };

        const page = createAskPage(app);
        document.body.appendChild(page.el);
        await page.show();
        await flushMicrotasks();

        const sel = page.el.querySelector('select.wb-chat-hist');
        sel.value = baseSession.id;
        sel.dispatchEvent(new Event('change'));
        await flushMicrotasks();

        const editBtn = [...page.el.querySelectorAll('.wb-msg-turn .wb-msg-act')]
            .find(b => b.textContent.trim() === 'Edit');
        expect(editBtn).toBeDefined();

        // Rapid double-click while store.create is pending: second click is locked out
        editBtn.click();
        expect(editBtn.disabled).toBe(true);
        editBtn.click();
        await flushMicrotasks();
        expect(createCount).toBe(1);

        resolveForkCreate();
        await flushMicrotasks();
        await flushMicrotasks();

        const textarea = page.el.querySelector('textarea.wb-input');
        const sendBtn = page.el.querySelector('button.wb-send');
        expect(textarea.value).toBe('Initial Q');
        expect(textarea.disabled).toBe(false);

        textarea.value = 'Edited Q';
        sendBtn.click();
        await flushMicrotasks();
        await flushMicrotasks();

        // Sent message cleared from input, entered message list, and reached AI once
        expect(textarea.value).toBe('');
        expect(page.el.querySelector('.wb-msg-me')?.textContent).toContain('Edited Q');
        expect(page.el.querySelector('.wb-reads.is-live')).not.toBeNull();
        expect(aiRequest).toHaveBeenCalledTimes(1);

        resolveAi({ text: 'Edited A', calls: [] });
        await flushMicrotasks();
        await flushMicrotasks();
        expect(page.el.textContent).toContain('Edited A');
        expect(textarea.value).toBe('');

        page.destroy();
    });
});
