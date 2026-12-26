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

function flushFrame() {
    return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

function buildUserSettingsDom() {
    const holder = document.createElement('div');
    holder.innerHTML = `
        <div id="user-settings-button" class="drawer">
            <div class="drawer-toggle">
                <div class="drawer-icon closedIcon"></div>
            </div>
            <div id="user-settings-block" class="drawer-content closedDrawer">
                <button id="us_tab_notifications" type="button" aria-selected="false"></button>
                <section id="us_panel_notifications" hidden>
                    <input id="message_complete_notification" type="checkbox" />
                </section>
            </div>
        </div>
    `;
    document.body.appendChild(holder);
    const drawerIcon = holder.querySelector('.drawer-icon');
    const drawerContent = holder.querySelector('#user-settings-block');
    const tabBtn = holder.querySelector('#us_tab_notifications');
    const panel = holder.querySelector('#us_panel_notifications');
    const checkbox = holder.querySelector('#message_complete_notification');
    checkbox.scrollIntoView = jest.fn();
    checkbox.focus = jest.fn();
    drawerIcon.addEventListener('click', () => {
        drawerContent.classList.add('openDrawer');
        drawerContent.classList.remove('closedDrawer');
    });
    tabBtn.addEventListener('click', () => {
        tabBtn.setAttribute('aria-selected', 'true');
        panel.hidden = false;
    });
    return { drawerIcon, drawerContent, tabBtn, panel, checkbox };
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

    test('renders checked and disabled with User Settings guide when global notification is off, and unlocks live when turned on', async () => {
        const dom = buildUserSettingsDom();
        const registry = createWorkbenchRegistry({ uiMode: 'advanced', entryMode: 'topbar' });
        const source = createFakeSource({}, { enabled: false, detailMode: 'content' });
        const wb = mountWorkbench({ source, registry, container: document.body, startCollapsed: false });

        try {
            await wb.open({ page: 'settings' });
            await flushMicrotasks();

            const toggle = document.querySelector('[data-wb-setting="background-system-notification"]');
            const guideBtn = document.querySelector('[data-wb-action="open-user-settings-notifications"]');
            expect(toggle).not.toBeNull();
            expect(toggle.getAttribute('aria-checked')).toBe('true');
            expect(toggle.disabled).toBe(true);
            expect(guideBtn).not.toBeNull();

            // Clicking the guide button collapses Workbench and opens/reveals User Settings notification toggle
            guideBtn.click();
            await flushFrame();
            expect(wb.isCollapsed()).toBe(true);
            expect(dom.drawerContent.classList.contains('openDrawer')).toBe(true);
            expect(dom.tabBtn.getAttribute('aria-selected')).toBe('true');
            expect(dom.panel.hidden).toBe(false);
            expect(dom.checkbox.scrollIntoView).toHaveBeenCalled();

            // User enables global notification; reopening Workbench updates the setting live without reload
            source.setGlobalNotificationState({ enabled: true });
            dom.checkbox.checked = true;
            dom.checkbox.dispatchEvent(new Event('change', { bubbles: true }));
            await wb.open({ page: 'settings' });
            await flushMicrotasks();

            const unlockedToggle = document.querySelector('[data-wb-setting="background-system-notification"]');
            expect(unlockedToggle.getAttribute('aria-checked')).toBe('true');
            expect(unlockedToggle.disabled).toBe(false);
            expect(document.querySelector('[data-wb-action="open-user-settings-notifications"]')).toBeNull();

            // User can now disable Workbench background system notification independently
            unlockedToggle.click();
            await flushMicrotasks();
            expect(source.readSettings().backgroundSystemNotification).toBe(false);
            const afterToggle = document.querySelector('[data-wb-setting="background-system-notification"]');
            expect(afterToggle.getAttribute('aria-checked')).toBe('false');
            expect(afterToggle.disabled).toBe(false);
        } finally {
            wb.close();
        }
    });

    test('refreshes prerequisite disabled state live while Settings page stays open when #message_complete_notification changes', async () => {
        const dom = buildUserSettingsDom();
        const registry = createWorkbenchRegistry({ uiMode: 'advanced', entryMode: 'topbar' });
        const source = createFakeSource({}, { enabled: false, detailMode: 'content' });
        const wb = mountWorkbench({ source, registry, container: document.body, startCollapsed: false });

        try {
            await wb.open({ page: 'settings' });
            await flushMicrotasks();

            expect(document.querySelector('[data-wb-setting="background-system-notification"]').disabled).toBe(true);

            source.setGlobalNotificationState({ enabled: true });
            dom.checkbox.checked = true;
            dom.checkbox.dispatchEvent(new Event('input', { bubbles: true }));
            await flushMicrotasks();

            expect(document.querySelector('[data-wb-setting="background-system-notification"]').disabled).toBe(false);
        } finally {
            wb.close();
        }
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

    test('stacks multiple concurrent in-app notices without clobbering each other or transient toasts', () => {
        const { wb, app } = mountWithCapturedApp({ globalNotif: { enabled: false, detailMode: 'content' } });
        setPageVisibility('visible', true);

        try {
            app.toast('Saved setting');
            app.notifyBackgroundResult({
                id: 'ask:1',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
                onOpen: jest.fn(),
            });
            app.notifyBackgroundResult({
                id: 'sd-studio:2',
                title: 'Image Studio',
                statusText: 'Image Studio reply is ready',
                error: true,
                inView: false,
                onOpen: jest.fn(),
            });

            expect(document.querySelectorAll('.wb-notice')).toHaveLength(2);
            expect(document.querySelector('.wb-toast')?.hidden).toBe(false);
            expect(document.querySelector('.wb-notice[data-notice-id="sd-studio:2"]')?.classList.contains('is-error')).toBe(true);

            // Dismissing via close button removes only that entry
            document.querySelector('.wb-notice[data-notice-id="ask:1"] [data-wb-notice-action="dismiss"]').click();
            expect(document.querySelectorAll('.wb-notice')).toHaveLength(1);
            expect(document.querySelector('.wb-notice')?.dataset.noticeId).toBe('sd-studio:2');

            // Programmatic dismiss removes the remaining entry
            app.dismissBackgroundNotification('sd-studio:2');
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

    test('hidden floating entry (entryMode === "menu") still displays clickable in-app notices when collapsed without showing the pill', () => {
        setPageVisibility('visible', true);
        const { wb, app } = mountWithCapturedApp({
            entryMode: 'menu',
            startCollapsed: true,
            globalNotif: { enabled: false, detailMode: 'content' },
        });

        try {
            expect(wb.isCollapsed()).toBe(true);
            const pill = document.querySelector('.wb-pill');
            expect(pill.hidden).toBe(true);

            const onOpen = jest.fn(() => { void wb.open({ ws: 'probe' }); });
            app.notifyBackgroundResult({
                id: 'ask:hidden-entry',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
                onOpen,
            });

            const notice = document.querySelector('.wb-notice[data-notice-id="ask:hidden-entry"]');
            expect(notice).not.toBeNull();
            expect(notice.closest('.wbench')).not.toBeNull();
            expect(pill.hidden).toBe(true);

            notice.querySelector('[data-wb-notice-action="open"]').click();
            expect(onOpen).toHaveBeenCalledTimes(1);
            expect(wb.isCollapsed()).toBe(false);
        } finally {
            wb.close();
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

    test('I3: hidden floating entry refreshes .wbench viewport dimensions when displaying a notice after resize', async () => {
        setPageVisibility('visible', true);
        const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
        const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
        let curW = 1280;
        let curH = 800;
        Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => curW });
        Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => curH });

        const { wb, app } = mountWithCapturedApp({
            entryMode: 'menu',
            startCollapsed: true,
            globalNotif: { enabled: false, detailMode: 'content' },
        });
        const layer = document.querySelector('.wbench');
        try {
            // Simulate viewport resize while collapsed with entryMode='menu'
            curW = 900;
            curH = 620;
            window.dispatchEvent(new Event('resize'));
            await flushFrame();

            app.notifyBackgroundResult({
                id: 'ask:resized',
                title: 'AI Assistant',
                statusText: 'AI Assistant reply is ready',
                inView: false,
                onOpen: jest.fn(),
            });
            await flushFrame();

            // Layer inline viewport dimensions must refresh to match resized viewport even with entryMode='menu'
            expect(layer.style.width).toBe('900px');
            expect(layer.style.height).toBe('620px');

            curW = 480;
            curH = 740;
            window.dispatchEvent(new Event('resize'));
            await flushFrame();
            expect(layer.style.width).toBe('480px');
            expect(layer.style.height).toBe('740px');
            expect(layer.classList.contains('is-compact')).toBe(true);
        } finally {
            wb.close();
            if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
            if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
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

    test('C1 & I1: cross-chat View jump survives a slower loadSnapshot() and unpins when user later switches to Chat C', async () => {
        let resolveAi;
        let pendingLoadResolvers = [];
        let holdLoadSnapshot = false;
        const { wb, source, switchChat } = mountAskWorkbench({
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
            await wb.open({ page: 'ask' });
            await flushMicrotasks();

            document.querySelector('.wb-input').value = 'Analyze Chat A';
            document.querySelector('.wb-send').click();
            await flushMicrotasks();

            // Collapse and switch to Chat B; hold loadSnapshot so store.get() beats loadSnapshot()
            wb.collapse();
            switchChat('chat-b.jsonl', 'bob.png');
            holdLoadSnapshot = true;

            resolveAi({ text: 'Chat A surviving reply.', calls: [] });
            await flushMicrotasks();
            await flushMicrotasks();

            const notice = document.querySelector('.wb-notice[data-notice-kind="ask"]');
            expect(notice).not.toBeNull();
            notice.querySelector('[data-wb-notice-action="open"]').click();
            await flushMicrotasks();
            await flushMicrotasks();

            // Chat A reply is visible while loadSnapshot is still pending
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Chat A surviving reply.');

            // Now release the delayed loadSnapshot() for Chat B -> must NOT wipe Chat A
            holdLoadSnapshot = false;
            for (const r of pendingLoadResolvers.splice(0)) r();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).toContain('Chat A surviving reply.');

            // Now user switches to Chat C -> must unpin Chat A and reset to Chat C empty view
            switchChat('chat-c.jsonl', 'carol.png');
            await wb.reload();
            await flushMicrotasks();
            await flushMicrotasks();
            expect(document.querySelector('.wb-chat-body')?.textContent).not.toContain('Chat A surviving reply.');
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

