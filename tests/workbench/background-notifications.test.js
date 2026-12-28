/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    readSettings,
    writeSettings,
    openUserSettingsNotificationControl,
} from '../../public/scripts/extensions/workbench/source-luker.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';

function flushMicrotasks() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function createFakeSource(initialSettings = {}, globalNotif = { enabled: false, detailMode: 'content' }) {
    let settings = {
        uiMode: 'advanced',
        entryMode: 'topbar',
        ai: { default: { connection: '', preset: '' }, ask: { connection: '', preset: '' } },
        rules: {},
        dismissed: {},
        ask: { systemPrompt: '' },
        skills: { visible: ['*'], deny: [] },
        customTools: [],
        seededDefaultCustomTools: true,
        hotkey: 'alt+w',
        defaultSize: 'small',
        backgroundSystemNotification: true,
        ...initialSettings,
    };
    let notifState = { ...globalNotif };
    const openUserSettingsNotifications = jest.fn(() => openUserSettingsNotificationControl(document));
    const source = {
        getContext: () => ({
            powerUserSettings: {
                message_complete_notification: notifState.enabled,
                message_complete_notification_detail_mode: notifState.detailMode,
            },
            extensionSettings: { workbench: settings },
            saveSettingsDebounced: jest.fn(),
        }),
        readSettings: () => JSON.parse(JSON.stringify(settings)),
        writeSettings: jest.fn((next) => {
            settings = JSON.parse(JSON.stringify(next));
            return true;
        }),
        loadSnapshot: jest.fn(async () => ({ chat: null, card: null, preset: null, budget: null, providers: {} })),
        subscribe: () => () => {},
        runRules: () => [],
        listAiChoices: jest.fn(async () => ({ connections: [], presets: [], errors: {} })),
        promptInfo: jest.fn(async () => ({ from: 'Built-in', custom: false, text: '' })),
        openUserSettingsNotifications,
        readGlobalNotificationSettings: () => ({ ...notifState }),
        setGlobalNotificationState(next) {
            notifState = { ...notifState, ...next };
        },
    };
    return source;
}

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
    localStorage.clear();
});

afterEach(() => {
    delete globalThis.Luker;
    jest.restoreAllMocks();
});

describe('workbench background system notification setting and prerequisite guide', () => {
    test('readSettings defaults backgroundSystemNotification to true and writeSettings preserves false', () => {
        const ctx = {
            extensionSettings: { workbench: { seededDefaultCustomTools: true, customTools: [] } },
            saveSettingsDebounced: jest.fn(),
        };
        const initial = readSettings(ctx);
        expect(initial.backgroundSystemNotification).toBe(true);

        writeSettings({ ...initial, backgroundSystemNotification: false }, ctx);
        const updated = readSettings(ctx);
        expect(updated.backgroundSystemNotification).toBe(false);
    });

});

function setPageVisibility(state, focused) {
    Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: state,
    });
    jest.spyOn(document, 'hasFocus').mockReturnValue(focused);
}

describe('workbench stacked in-app notices and background notification center', () => {
    afterEach(() => {
        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
        });
        delete window.Notification;
        delete window.LukerIOS;
        delete window.LukerAndroid;
        delete window.LukerHarmony;
        jest.useRealTimers();
    });

    function installMockBrowserNotification(permission = 'granted') {
        const instances = [];
        function MockNotification(title, opts) {
            this.title = title;
            this.opts = opts;
            this.onclick = null;
            this.close = jest.fn();
            instances.push(this);
        }
        MockNotification.permission = permission;
        MockNotification.requestPermission = jest.fn();
        window.Notification = MockNotification;
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        jest.spyOn(window, 'focus').mockImplementation(() => {});
        return { MockNotification, instances };
    }

    function mountWithCapturedApp({ entryMode = 'topbar', settings = {}, globalNotif = { enabled: true, detailMode: 'content' }, startCollapsed = true } = {}) {
        let capturedApp = null;
        const registry = createWorkbenchRegistry({ uiMode: 'advanced', entryMode });
        registry.registerWorkspace({
            id: 'probe',
            title: 'Probe',
            mount(container, { app }) {
                capturedApp = app;
                const el = document.createElement('div');
                container.appendChild(el);
                return { el };
            },
        });
        const source = createFakeSource({ entryMode, ...settings }, globalNotif);
        const wb = mountWorkbench({ source, registry, container: document.body, startCollapsed: false });
        wb.open({ ws: 'probe' });
        if (startCollapsed) wb.collapse();
        return { wb, source, app: capturedApp };
    }

    test('enforces the 2x2 trigger matrix across inView and pageForeground', () => {
        const { instances } = installMockBrowserNotification('granted');
        const { wb, app } = mountWithCapturedApp({ globalNotif: { enabled: true, detailMode: 'content' } });

        try {
            // 1. inView=true, pageForeground=true -> neither in-app nor system
            setPageVisibility('visible', true);
            const r1 = app.notifyBackgroundResult({
                id: 'ask:s1',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                previewText: 'Here is the answer',
                inView: true,
            });
            expect(r1.inApp).toBe('skipped');
            expect(r1.system.sent).toBe(false);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
            expect(instances).toHaveLength(0);

            // 2. inView=false, pageForeground=true -> immediate in-app notice, no system notification
            const onOpen = jest.fn();
            const r2 = app.notifyBackgroundResult({
                id: 'ask:s2',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                previewText: 'Done',
                inView: false,
                onOpen,
            });
            expect(r2.inApp).toBe('shown');
            expect(r2.system.sent).toBe(false);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(1);
            expect(instances).toHaveLength(0);

            document.querySelector('.wb-notice [data-wb-notice-action="open"]').click();
            expect(onOpen).toHaveBeenCalledTimes(1);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // 3. inView=true, pageForeground=false -> system notification only, no in-app notice
            setPageVisibility('hidden', false);
            const r3 = app.notifyBackgroundResult({
                id: 'ask:s3',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                previewText: 'Hidden tab reply',
                inView: true,
            });
            expect(r3.inApp).toBe('skipped');
            expect(r3.system.sent).toBe(true);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
            expect(instances).toHaveLength(1);
            expect(instances[0].opts.body).toBe('Hidden tab reply');
        } finally {
            wb.close();
        }
    });

    test('defers in-app notice while page is hidden until visibility returns, and cancels deferred notice when system notification is clicked', () => {
        jest.useFakeTimers();
        const { instances } = installMockBrowserNotification('granted');
        const { wb, app } = mountWithCapturedApp({ globalNotif: { enabled: true, detailMode: 'status' } });

        try {
            setPageVisibility('hidden', false);
            const onOpenA = jest.fn();
            const onOpenB = jest.fn();

            const resA = app.notifyBackgroundResult({
                id: 'ask:a',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                previewText: 'Private reply text',
                inView: false,
                onOpen: onOpenA,
            });
            const resB = app.notifyBackgroundResult({
                id: 'sd-studio:b',
                title: 'Image Studio',
                statusText: 'Image Studio generated 1 image(s)',
                previewText: 'A cat on a roof',
                inView: false,
                onOpen: onOpenB,
            });

            expect(resA.inApp).toBe('deferred');
            expect(resB.inApp).toBe('deferred');
            expect(resA.system.sent).toBe(true);
            expect(resB.system.sent).toBe(true);
            // Privacy mode 'status' must not leak previewText
            expect(instances[0].opts.body).toBe('AI Assistant reply is ready');
            expect(instances[1].opts.body).toBe('Image Studio generated 1 image(s)');
            // Neither in-app notice is rendered yet, nor expired while hidden
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
            jest.advanceTimersByTime(60_000);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // Clicking system notification for A cancels deferred A and opens A
            instances[0].onclick();
            expect(onOpenA).toHaveBeenCalledTimes(1);

            // Returning to foreground displays only the remaining deferred notice B and starts its timer now
            setPageVisibility('visible', true);
            document.dispatchEvent(new Event('visibilitychange'));

            const notices = document.querySelectorAll('.wb-notice');
            expect(notices).toHaveLength(1);
            expect(notices[0].dataset.noticeId).toBe('sd-studio:b');

            // Auto-dismisses after returning to foreground
            jest.advanceTimersByTime(10_500);
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
        } finally {
            wb.close();
        }
    });

    test('enforces global prerequisite and Workbench toggle for system notifications while keeping in-app notices active', () => {
        const { instances } = installMockBrowserNotification('granted');
        setPageVisibility('hidden', false);

        // Case 1: global off -> no system notification, in-app still queued
        const m1 = mountWithCapturedApp({ globalNotif: { enabled: false, detailMode: 'content' } });
        try {
            const res = m1.app.notifyBackgroundResult({
                id: 'ask:g-off',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
            });
            expect(res.system.sent).toBe(false);
            expect(res.inApp).toBe('deferred');
            expect(instances).toHaveLength(0);
        } finally {
            m1.wb.close();
        }

        // Case 2: global on, Workbench switch explicitly off -> no system notification, in-app still queued
        const m2 = mountWithCapturedApp({
            settings: { backgroundSystemNotification: false },
            globalNotif: { enabled: true, detailMode: 'content' },
        });
        try {
            const res = m2.app.notifyBackgroundResult({
                id: 'ask:wb-off',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
            });
            expect(res.system.sent).toBe(false);
            expect(res.inApp).toBe('deferred');
            expect(instances).toHaveLength(0);
        } finally {
            m2.wb.close();
        }
    });

    test('I4: does not flush deferred notices while visible but unfocused, and flushes once window regains focus', () => {
        jest.useFakeTimers();
        installMockBrowserNotification('granted');
        const { wb, app } = mountWithCapturedApp({ globalNotif: { enabled: true, detailMode: 'content' } });

        try {
            setPageVisibility('visible', false);
            const res = app.notifyBackgroundResult({
                id: 'ask:unfocused',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
                onOpen: jest.fn(),
            });
            expect(res.inApp).toBe('deferred');
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // visibilitychange while still unfocused must NOT prematurely flush
            document.dispatchEvent(new Event('visibilitychange'));
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // Regaining focus flushes and starts countdown
            setPageVisibility('visible', true);
            window.dispatchEvent(new Event('focus'));
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(1);
        } finally {
            wb.close();
        }
    });

});

function createMemorySessionStore() {
    const byScope = new Map();
    let seq = 0;
    const keyOf = (scopeOpts) => JSON.stringify(scopeOpts || { scope: 'global' });
    return {
        async list(_kind, scopeOpts) {
            const list = [...(byScope.get(keyOf(scopeOpts))?.values() || [])];
            return list.map(s => ({ id: s.id, kind: s.kind, title: s.title, updatedAt: s.updatedAt }));
        },
        async get(id, scopeOpts) {
            const hit = byScope.get(keyOf(scopeOpts))?.get(id);
            return hit ? JSON.parse(JSON.stringify(hit)) : null;
        },
        async create(data, scopeOpts) {
            const k = keyOf(scopeOpts);
            if (!byScope.has(k)) byScope.set(k, new Map());
            const id = data?.id || `sess_${++seq}`;
            const record = {
                id,
                kind: data?.kind || 'ask',
                title: data?.title || 'New conversation',
                turns: Array.isArray(data?.turns) ? JSON.parse(JSON.stringify(data.turns)) : [],
                updatedAt: Date.now(),
            };
            byScope.get(k).set(id, record);
            return JSON.parse(JSON.stringify(record));
        },
        async update(id, patch, scopeOpts) {
            const bucket = byScope.get(keyOf(scopeOpts));
            const cur = bucket?.get(id);
            if (!cur) return null;
            const next = { ...cur, ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
            bucket.set(id, next);
            return JSON.parse(JSON.stringify(next));
        },
        async remove(id, scopeOpts) {
            byScope.get(keyOf(scopeOpts))?.delete(id);
        },
    };
}

describe('workbench AI Assistant background notifications', () => {
    let origFetch;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            const u = String(url || '');
            if (u.includes('/api/ai/turns/begin')) {
                return { ok: true, status: 200, json: async () => ({ ok: true, attachments: [] }), text: async () => '{}' };
            }
            if (u.includes('/api/ai/turns/finalize')) {
                return { ok: true, status: 200, json: async () => ({ ok: true, changes: [] }), text: async () => '{}' };
            }
            return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
        });
        setPageVisibility('visible', true);
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        delete window.Notification;
    });

    function mountAskWorkbench({ aiRequestImpl, chatId = 'chat-a.jsonl', avatar = 'alice.png', globalNotif = { enabled: false, detailMode: 'content' } } = {}) {
        let currentChat = { chatId, avatar };
        const sessions = createMemorySessionStore();
        const registry = createWorkbenchRegistry({ uiMode: 'advanced', entryMode: 'topbar' });
        const baseSource = createFakeSource({}, globalNotif);
        const source = {
            ...baseSource,
            getContext: () => ({
                ...baseSource.getContext(),
                characters: [{ avatar: currentChat.avatar, name: currentChat.avatar, chat: currentChat.chatId }],
                characterId: 0,
                getCurrentChatId: () => currentChat.chatId,
                resolveChatStateTarget: () => ({ is_group: false, avatar_url: currentChat.avatar, file_name: currentChat.chatId }),
                getRequestHeaders: () => ({}),
            }),
            createSessions: () => sessions,
            loadSnapshot: jest.fn(async () => ({
                chat: {
                    chatId: currentChat.chatId,
                    label: currentChat.chatId,
                    floors: 2,
                    target: { is_group: false, avatar_url: currentChat.avatar, file_name: currentChat.chatId },
                },
                card: { name: currentChat.avatar, avatar: currentChat.avatar, books: [] },
                preset: { name: 'Default' },
                budget: null,
                providers: {},
            })),
            aiRequest: jest.fn(aiRequestImpl),
            listRequests: jest.fn(async () => []),
            frontendLogCount: jest.fn(async () => 0),
            debugLoggingOn: () => true,
            resolveAskBudget: () => ({ maxContext: 32000, maxTokens: 1024, acceptsImages: true, acceptsFiles: false }),
        };
        const wb = mountWorkbench({ source, registry, container: document.body, startCollapsed: false });
        return {
            wb,
            source,
            sessions,
            switchChat(nextChatId, nextAvatar = 'bob.png') {
                currentChat = { chatId: nextChatId, avatar: nextAvatar };
            },
        };
    }

    test('shows in-app notice when collapsed and opens back to the exact session across a chat switch', async () => {
        let resolveAi;
        const { wb, switchChat } = mountAskWorkbench({
            aiRequestImpl: () => new Promise((resolve) => { resolveAi = resolve; }),
        });

        try {
            await wb.open({ page: 'ask' });
            await flushMicrotasks();

            const textarea = document.querySelector('.wb-input');
            textarea.value = 'Check chat A memory';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            // Collapse Workbench and switch active chat to Chat B while ask is still in flight
            wb.collapse();
            switchChat('chat-b.jsonl', 'bob.png');

            resolveAi({ text: 'Chat A memory analysis complete.', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            const notice = document.querySelector('.wb-notice[data-notice-kind="ask"]');
            expect(notice).not.toBeNull();
            expect(wb.isCollapsed()).toBe(true);

            // Clicking View reopens Workbench on Chat A's session and survives expand->load->onSnapshot
            notice.querySelector('[data-wb-notice-action="open"]').click();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(wb.isCollapsed()).toBe(false);
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Chat A memory analysis complete.');
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
        } finally {
            wb.close();
        }
    });

    test('notifies on non-aborted error while collapsed, and stays silent when stopped by user', async () => {
        let rejectFirst;
        let callIdx = 0;
        const { wb } = mountAskWorkbench({
            aiRequestImpl: (_role, { signal }) => new Promise((_resolve, reject) => {
                callIdx += 1;
                if (callIdx === 1) {
                    rejectFirst = reject;
                } else {
                    signal?.addEventListener('abort', () => reject(new Error('Stopped')), { once: true });
                }
            }),
        });

        try {
            await wb.open({ page: 'ask' });
            await flushMicrotasks();

            const textarea = document.querySelector('.wb-input');
            textarea.value = 'Trigger error';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            wb.collapse();
            rejectFirst(new Error('Upstream timeout'));
            await flushMicrotasks();
            await flushMicrotasks();

            const errNotice = document.querySelector('.wb-notice.is-error[data-notice-kind="ask"]');
            expect(errNotice).not.toBeNull();
            errNotice.querySelector('[data-wb-notice-action="dismiss"]').click();
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // Second run: user clicks Stop -> no background notification
            await wb.open({ page: 'ask', newSession: true });
            await flushMicrotasks();
            const textarea2 = document.querySelector('.wb-input');
            textarea2.value = 'Cancel me';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            const stopBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('Stop answering'));
            expect(stopBtn).toBeDefined();
            stopBtn.click();
            wb.collapse();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
        } finally {
            wb.close();
        }
    });

    test('does not show in-app notice when user stays on the same visible session in foreground', async () => {
        let resolveAi;
        const { wb } = mountAskWorkbench({
            aiRequestImpl: () => new Promise((resolve) => { resolveAi = resolve; }),
        });

        try {
            await wb.open({ page: 'ask' });
            await flushMicrotasks();

            document.querySelector('.wb-input').value = 'Stay here';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            resolveAi({ text: 'Inline reply', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Inline reply');
        } finally {
            wb.close();
        }
    });

    test('C1 & I1: cross-chat View jump survives a slower loadSnapshot() and keeps global session active across further chat switches, while unpinning legacy chat-scoped sessions on Chat C', async () => {
        let resolveAi;
        let pendingLoadResolvers = [];
        let holdLoadSnapshot = false;
        const { wb, source, sessions, switchChat } = mountAskWorkbench({
            aiRequestImpl: () => new Promise((resolve) => { resolveAi = resolve; }),
        });
        const origLoad = source.loadSnapshot;
        source.loadSnapshot = jest.fn(async () => {
            if (holdLoadSnapshot) {
                await new Promise((resolve) => { pendingLoadResolvers.push(resolve); });
            }
            return origLoad();
        });

        try {
            // Part 1: New global Ask session survives slower loadSnapshot() and remains open across Chat C
            await wb.open({ page: 'ask' });
            await flushMicrotasks();

            document.querySelector('.wb-input').value = 'Analyze Chat A';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            wb.collapse();
            switchChat('chat-b.jsonl', 'bob.png');
            holdLoadSnapshot = true;

            resolveAi({ text: 'Global surviving reply.', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            const notice = document.querySelector('.wb-notice[data-notice-kind="ask"]');
            expect(notice).not.toBeNull();
            notice.querySelector('[data-wb-notice-action="open"]').click();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Global surviving reply.');

            holdLoadSnapshot = false;
            for (const r of pendingLoadResolvers.splice(0)) r();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Global surviving reply.');

            switchChat('chat-c.jsonl', 'carol.png');
            await wb.reload();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Global surviving reply.');

            // Part 2: Legacy chat-scoped session pinned on Chat B unpins when switching to Chat C
            switchChat('chat-a.jsonl', 'alice.png');
            const legacyChatA = await sessions.create({
                kind: 'ask',
                title: 'Legacy Chat A Session',
                turns: [
                    { role: 'user', text: 'Old Chat A question', at: 1 },
                    { role: 'ai', answer: 'Old Chat A answer', at: 2 },
                ],
            }, { scope: 'chat', target: { is_group: false, avatar_url: 'alice.png', file_name: 'chat-a.jsonl' } });
            await wb.open({ page: 'ask', sessionId: legacyChatA.id });
            await flushMicrotasks();
            document.querySelector('.wb-input').value = 'Follow up on legacy Chat A';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            wb.collapse();
            switchChat('chat-b.jsonl', 'bob.png');
            holdLoadSnapshot = true;

            resolveAi({ text: 'Legacy Chat A reply.', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            const legacyNotice = document.querySelector('.wb-notice[data-notice-kind="ask"]');
            expect(legacyNotice).not.toBeNull();
            legacyNotice.querySelector('[data-wb-notice-action="open"]').click();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Legacy Chat A reply.');

            holdLoadSnapshot = false;
            for (const r of pendingLoadResolvers.splice(0)) r();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Legacy Chat A reply.');

            switchChat('chat-c.jsonl', 'carol.png');
            await wb.reload();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).not.toContain('Legacy Chat A reply.');
        } finally {
            wb.close();
        }
    });

    test('I5: does not emit a success notice when session was deleted or saving the AI turn fails', async () => {
        let resolveAi;
        let mode = 'deleted';
        const { wb, sessions } = mountAskWorkbench({
            aiRequestImpl: () => new Promise((resolve) => { resolveAi = resolve; }),
        });
        const origGet = sessions.get.bind(sessions);
        const origUpdate = sessions.update.bind(sessions);
        let updateCalls = 0;
        sessions.get = async (id, scopeOpts) => {
            if (mode === 'deleted' && updateCalls >= 1) return null;
            return origGet(id, scopeOpts);
        };
        sessions.update = async (id, patch, scopeOpts) => {
            updateCalls += 1;
            if (mode === 'save-error' && updateCalls >= 2) {
                throw new Error('storage write failed');
            }
            return origUpdate(id, patch, scopeOpts);
        };

        try {
            // Case 1: session deleted before AI reply finishes -> no completion notice
            await wb.open({ page: 'ask' });
            await flushMicrotasks();
            document.querySelector('.wb-input').value = 'Deleted mid-flight';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();
            wb.collapse();

            resolveAi({ text: 'Orphan reply', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(0);

            // Case 2: saving the AI turn throws -> emit error notice (not success notice)
            mode = 'save-error';
            updateCalls = 0;
            await wb.open({ page: 'ask', newSession: true });
            await flushMicrotasks();
            document.querySelector('.wb-input').value = 'Save fails';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();
            wb.collapse();

            resolveAi({ text: 'Unsaved reply', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            const notices = document.querySelectorAll('.wb-notice[data-notice-kind="ask"]');
            expect(notices).toHaveLength(1);
            expect(notices[0].classList.contains('is-error')).toBe(true);
        } finally {
            wb.close();
        }
    });
});
