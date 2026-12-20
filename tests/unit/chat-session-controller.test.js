// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    CHAT_RENAME_FAILURE_REASONS,
    createChatSessionController,
    describeChatRenameFailure,
} from '../../public/scripts/chats/session-controller.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { createChatTransitionCoordinator } from '../../public/scripts/lib/chat-transition-coordinator.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';

function createFakeJQuery(elements = {}) {
    const getRecord = (selector) => {
        if (!elements[selector]) {
            elements[selector] = {
                value: '',
                text: '',
                html: '',
                attrs: {},
                props: {},
                classes: new Set(),
                visible: true,
                scrollTopVal: 0,
                listeners: {},
                childrenList: [],
                childrenMap: {},
                length: 1,
                removed: false,
            };
        }
        return elements[selector];
    };

    const wrap = (record, selector = '') => {
        const api = {
            get length() {
                return record ? record.length : 0;
            },
            val(...args) {
                if (args.length === 0) return record?.value ?? '';
                if (record) record.value = args[0];
                return api;
            },
            text(...args) {
                if (args.length === 0) return record?.text ?? '';
                if (record) record.text = args[0];
                return api;
            },
            html(...args) {
                if (args.length === 0) return record?.html ?? '';
                if (record) record.html = args[0];
                return api;
            },
            attr(name, value) {
                if (arguments.length === 1) return record?.attrs?.[name];
                if (record) {
                    if (value === null || value === undefined) delete record.attrs[name];
                    else record.attrs[name] = String(value);
                }
                return api;
            },
            prop(name, value) {
                if (arguments.length === 1) return record?.props?.[name];
                if (record) record.props[name] = value;
                return api;
            },
            is(expr) {
                if (expr === ':visible') return Boolean(record?.visible && record?.length > 0);
                if (expr === 'input:visible, textarea:visible') return Boolean(record?.isInput && record?.visible);
                return false;
            },
            empty() {
                if (record) {
                    record.childrenList = [];
                    record.childrenMap = {};
                    record.html = '';
                }
                return api;
            },
            children(subSelector) {
                if (!record) return wrap(null);
                if (!subSelector) {
                    return wrap({
                        length: record.childrenList.length,
                        childrenList: record.childrenList,
                        remove() {
                            record.childrenList = [];
                            record.childrenMap = {};
                        },
                        last() {
                            return wrap(record.childrenList[record.childrenList.length - 1] ?? null);
                        },
                    });
                }
                if (subSelector === '.mes') {
                    return {
                        last() {
                            const lastChild = record.childrenList[record.childrenList.length - 1] ?? null;
                            return {
                                remove() {
                                    if (lastChild) {
                                        lastChild.removed = true;
                                        record.childrenList.pop();
                                    }
                                },
                            };
                        },
                    };
                }
                const childKey = `${selector} ${subSelector}`;
                const child = getRecord(childKey);
                record.childrenMap[subSelector] = child;
                return wrap(child, childKey);
            },
            find(subSelector) {
                if (!record) return wrap(null);
                const mesMatch = /^\.mes\[mesid="(\d+)"\]$/.exec(subSelector);
                if (mesMatch) {
                    const id = Number(mesMatch[1]);
                    const found = record.childrenList.find((item) => item && !item.removed && Number(item.attrs?.mesid) === id);
                    return wrap(found ?? null, `${selector} ${subSelector}`);
                }
                const childKey = `${selector} ${subSelector}`;
                const child = getRecord(childKey);
                record.childrenMap[subSelector] = child;
                return wrap(child, childKey);
            },
            clone() {
                const cloneRec = {
                    value: '',
                    text: '',
                    html: '',
                    attrs: {},
                    props: {},
                    classes: new Set(),
                    visible: true,
                    scrollTopVal: 0,
                    listeners: {},
                    childrenList: [],
                    childrenMap: {},
                    length: 1,
                    removed: false,
                };
                return wrap(cloneRec, `${selector}:clone`);
            },
            append(item) {
                if (record) {
                    const targetRec = item?.__record ?? item;
                    record.childrenList.push(targetRec);
                }
                return api;
            },
            remove() {
                if (record) {
                    record.removed = true;
                    record.length = 0;
                    record.childrenList = [];
                }
                return api;
            },
            offset() {
                return { top: 42 };
            },
            parent() {
                return wrap({
                    offset() { return { top: 10 }; },
                });
            },
            scrollTop(val) {
                if (arguments.length === 0) return record?.scrollTopVal ?? 0;
                if (record) record.scrollTopVal = val;
                return api;
            },
            off(eventName) {
                if (record) delete record.listeners[eventName];
                return api;
            },
            on(eventName, fn) {
                if (record) {
                    record.listeners[eventName] = record.listeners[eventName] || [];
                    record.listeners[eventName].push(fn);
                }
                return api;
            },
            trigger(eventName) {
                if (record && record.listeners[eventName]) {
                    for (const fn of record.listeners[eventName]) {
                        fn();
                    }
                }
                if (record) {
                    record.triggered = record.triggered || [];
                    record.triggered.push(eventName);
                }
                return api;
            },
            __record: record,
        };
        return api;
    };

    const $ = (input) => {
        if (typeof input === 'string') {
            return wrap(getRecord(input), input);
        }
        if (input && typeof input === 'object' && input.__record) {
            return input;
        }
        return wrap(input ?? null);
    };
    $.__elements = elements;
    return $;
}

function makeChatElement($) {
    const el = $('#chat');
    return el;
}

function makeResponse({ ok = true, status = 200, jsonData = {}, textData = '', contentType = 'application/json' } = {}) {
    return {
        ok,
        status,
        statusText: ok ? 'OK' : 'Error',
        headers: {
            get(name) {
                if (String(name).toLowerCase() === 'content-type') return contentType;
                return null;
            },
        },
        async json() {
            return jsonData;
        },
        async text() {
            return textData || (typeof jsonData === 'string' ? jsonData : JSON.stringify(jsonData));
        },
    };
}

function createHarness(overrides = {}) {
    const elements = {};
    const $ = overrides.$ ?? createFakeJQuery(elements);
    const chatElement = overrides.chatElement ?? makeChatElement($);

    const state = {
        chat: [],
        characters: [
            {
                name: 'Alice',
                avatar: 'alice.png',
                chat: 'Alice - Initial',
                first_mes: 'Hello from Alice',
                data: {
                    name: 'Alice',
                    first_mes: 'Hello from Alice',
                    alternate_greetings: [],
                },
            },
        ],
        groups: [],
        this_chid: '0',
        selected_group: null,
        menu_type: 'characters',
        name2: 'Alice',
        chat_metadata: { integrity: 'init-int' },
        extension_prompts: { foo: { value: 'bar' } },
        is_delete_mode: false,
        this_edit_mes_id: undefined,
        selected_button: '',
        itemizedPrompts: [{ id: 1 }],
        saveCharacterDebounced: { __debounced: true },
    };

    const toastr = {
        error: jest.fn(),
        warning: jest.fn(),
        success: jest.fn(),
    };

    const loaderHandle = { hide: jest.fn(async () => {}) };
    const loader = {
        show: jest.fn(() => loaderHandle),
        ToastMode: { STATIC: 'static' },
    };

    const coordinator = createChatTransitionCoordinator({
        isGenerating: () => false,
        hasActiveMessageEdit: () => false,
        getStreamingProcessor: () => null,
        clearStreamingProcessorIfSame: () => {},
        stopGeneration: () => {},
        confirmPopup: async () => 1,
        escapeHtml: (s) => String(s ?? ''),
        t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
        translate: (s) => s,
        negativePopupResult: 0,
    });

    const host = {
        $,
        document: { activeElement: null, querySelector: () => null },
        toastr,
        loader,
        DOMPurify: { sanitize: (v) => String(v ?? '') },
        POPUP_TYPE: { CONFIRM: 2, TEXT: 1 },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0 },
        regex_placement: { AI_OUTPUT: 2 },
        system_message_types: { ASSISTANT_NOTE: 'assistant_note' },
        fetch: jest.fn(async () => makeResponse({ jsonData: [] })),
        setTimeout: jest.fn((fn) => {
            fn();
            return 1;
        }),
        getChat: () => state.chat,
        getCharacters: () => state.characters,
        getGroups: () => state.groups,
        getThisChid: () => state.this_chid,
        getSelectedGroup: () => state.selected_group,
        getMenuType: () => state.menu_type,
        getName2: () => state.name2,
        setName2: (value) => { state.name2 = value; },
        getNeutralCharacterName: () => 'Assistant',
        getChatMetadata: () => state.chat_metadata,
        setChatMetadata: (value) => { state.chat_metadata = value; },
        setExtensionPrompts: (value) => { state.extension_prompts = value; },
        getIsDeleteMode: () => state.is_delete_mode,
        getThisEditMesId: () => state.this_edit_mes_id,
        setThisEditMesId: (value) => { state.this_edit_mes_id = value; },
        setSelectedButton: (value) => { state.selected_button = value; },
        getChatElement: () => chatElement,
        getItemizedPrompts: () => state.itemizedPrompts,
        getSaveCharacterDebounced: () => state.saveCharacterDebounced,
        getChatTransitionCoordinator: () => coordinator,
        beginChatTransition: () => coordinator.beginChatTransition(),
        ensureChatTransition: () => coordinator.ensureChatTransition(),
        endChatTransition: (epoch) => coordinator.endChatTransition(epoch),
        getChatTransitionEpoch: () => coordinator.getChatTransitionEpoch(),
        confirmChatSwitchGuard: jest.fn(async () => true),
        waitForChatSwitchAvailability: jest.fn(async () => true),
        getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' })),
        getCurrentChatId: jest.fn(() => {
            if (state.selected_group) {
                return state.groups.find((g) => g.id === state.selected_group)?.chat_id;
            }
            return state.this_chid !== undefined ? state.characters[state.this_chid]?.chat : undefined;
        }),
        getCharacterName: jest.fn((c) => c?.name ?? ''),
        getCharacterFirstMessage: jest.fn((c) => c?.first_mes ?? c?.data?.first_mes ?? ''),
        getCharacterAlternateGreetings: jest.fn((c) => c?.data?.alternate_greetings ?? []),
        getMessageTimeStamp: jest.fn(() => '2026-12-20T00:00:00Z'),
        getRegexedString: jest.fn((s) => s),
        getThumbnailUrl: jest.fn((type, file) => `/thumb/${type}/${file}`),
        getContext: jest.fn(() => ({ characterId: state.this_chid })),
        unshallowCharacter: jest.fn(async () => {}),
        fetchMediaDeletionCandidates: jest.fn(async () => ({ groups: [], boundLorebooks: [] })),
        promptMediaDeletion: jest.fn(async () => ({ action: 'skip' })),
        callGenericPopup: jest.fn(async () => 1),
        flushPendingSettingsSave: jest.fn(async () => {}),
        reconcileServerSettingsDelta: jest.fn(),
        syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
        sanitizeDefaultChatPrefix: jest.fn((name) => String(name || 'Chat')),
        humanizedDateTime: jest.fn(() => '2026-12-20@10h00m00s'),
        openWelcomeScreen: jest.fn(async () => {}),
        sortMoments: jest.fn((a, b) => b.value - a.value),
        timestampToMoment: jest.fn((ts) => ({
            value: Number(ts) || 0,
            format: () => String(ts),
        })),
        saveItemizedPrompts: jest.fn(async () => {}),
        loadItemizedPrompts: jest.fn(async () => {}),
        deleteItemizedPromptForMessage: jest.fn(),
        stopLukerGenerationRecovery: jest.fn(),
        cancelDebouncedChatSave: jest.fn(),
        cancelDebouncedMetadataSave: jest.fn(),
        closeMessageEditor: jest.fn(),
        getFirstDisplayedMessageId: jest.fn(() => 0),
        deleteSwipe: jest.fn(async () => {}),
        updateViewMessageIds: jest.fn(),
        patchChatMessages: jest.fn(async () => true),
        saveChatConditional: jest.fn(async () => {}),
        refreshSwipeButtons: jest.fn(),
        preserveNeutralChat: jest.fn(),
        restoreNeutralChat: jest.fn(),
        getGroupChat: jest.fn(async () => {}),
        resetChatState: jest.fn(),
        loadCharacters: jest.fn(async () => {}),
        maybeApplyCharacterBoundPreset: jest.fn(async () => {}),
        autoSelectPreset: jest.fn(async () => {}),
        printMessages: jest.fn(async () => {}),
        select_selected_character: jest.fn(),
        extractMessageById: jest.fn(),
        ensureMessageMediaIsArray: jest.fn(),
        uuidv4: jest.fn(() => 'generated-uuid'),
        consumePendingForceOverwrite: jest.fn(),
        resolveChatStateTarget: jest.fn(() => ({ kind: 'character', id: '0' })),
        rememberChatMetadataSnapshot: jest.fn(),
        rememberChatMessageSnapshot: jest.fn(),
        delay: jest.fn(async () => {}),
        debounce: jest.fn((fn) => fn),
        flashHighlight: jest.fn(),
        addChatBackupsBrowser: jest.fn(),
        createNewGroupChat: jest.fn(async () => {}),
        editGroup: jest.fn(async () => {}),
        deleteGroupChat: jest.fn(async () => {}),
        renameGroupChat: jest.fn(),
        buildActiveChatSaveContext: jest.fn(() => ({ kind: 'character', chatId: 'Alice - Initial' })),
        saveGroupChat: jest.fn(async () => {}),
        saveChatInternal: jest.fn(async () => {}),
        finishActiveChatSaveContext: jest.fn(),
        equalsIgnoreCaseAndAccents: jest.fn((a, b) => String(a).toLowerCase() === String(b).toLowerCase()),
        reloadCurrentChat: jest.fn(async () => {}),
        escapeHtml: jest.fn((s) => String(s ?? '')),
        cancelDebounce: jest.fn(),
        resetSelectedGroup: jest.fn(() => { state.selected_group = null; }),
        setCharacterId: jest.fn((id) => { state.this_chid = id; }),
        setCharacterName: jest.fn((name) => { state.name2 = name; }),
        setActiveCharacter: jest.fn(),
        setActiveGroup: jest.fn(),
        select_rm_characters: jest.fn(),
        openPermanentAssistantChat: jest.fn(async () => true),
        sendSystemMessage: jest.fn(),
        ...overrides,
    };

    const controller = createChatSessionController(host);
    return { controller, host, state, $, elements, chatElement, toastr, coordinator, loader, loaderHandle };
}

describe('chat session controller', () => {
    const originalFetch = globalThis.fetch;
    const originalLocalStorage = globalThis.localStorage;
    const emitted = [];
    const listeners = [];

    beforeEach(() => {
        resetResourceReads();
        const store = new Map();
        globalThis.localStorage = {
            getItem: (key) => (store.has(key) ? store.get(key) : null),
            setItem: (key, value) => { store.set(key, String(value)); },
            removeItem: (key) => { store.delete(key); },
            clear: () => { store.clear(); },
        };
        emitted.length = 0;
        listeners.length = 0;
        for (const key of [
            event_types.MESSAGE_DELETED,
            event_types.CHAT_CHANGED,
            event_types.CHAT_CREATED,
            event_types.CHAT_LOADED,
            event_types.MESSAGE_RECEIVED,
            event_types.CHARACTER_MESSAGE_RENDERED,
            event_types.CHAT_RENAMED,
            event_types.CHAT_DELETED,
        ]) {
            const fn = (...args) => emitted.push({ type: key, args });
            listeners.push([key, fn]);
            eventSource.on(key, fn);
        }
    });

    afterEach(() => {
        resetResourceReads();
        globalThis.fetch = originalFetch;
        globalThis.localStorage = originalLocalStorage;
        for (const [key, fn] of listeners) {
            eventSource.removeListener(key, fn);
        }
    });

    test('describeChatRenameFailure maps every known server reason, unreachable status 0, and unknown HTTP errors', () => {
        for (const [code, getMessage] of Object.entries(CHAT_RENAME_FAILURE_REASONS)) {
            expect(describeChatRenameFailure(400, { error: code })).toBe(getMessage());
        }
        expect(describeChatRenameFailure(0, null)).toBe('Could not reach the server.');
        expect(describeChatRenameFailure(500, { error: 'unexpected_code' })).toBe('The server refused the rename.');
    });

    test('clearChat cancels active work, resets prompts and delete mode, and clears chat and metadata when clearData is true', async () => {
        const { controller, host, state, $ } = createHarness();
        state.chat.push({ mes: 'hi', is_user: true });
        state.is_delete_mode = true;

        const clearEpoch = await controller.clearChat({ clearData: true });

        expect(clearEpoch).toBe(host.getChatTransitionEpoch());
        expect(host.stopLukerGenerationRecovery).toHaveBeenCalledTimes(1);
        expect(host.cancelDebouncedChatSave).toHaveBeenCalledTimes(1);
        expect(host.cancelDebouncedMetadataSave).toHaveBeenCalledTimes(1);
        expect(host.closeMessageEditor).toHaveBeenCalledTimes(1);
        expect(state.extension_prompts).toEqual({});
        expect($('#dialogue_del_mes_cancel').__record.triggered).toContain('click');
        expect(host.saveItemizedPrompts).toHaveBeenCalledWith('Alice - Initial');
        expect(state.itemizedPrompts).toHaveLength(0);
        expect(state.chat).toHaveLength(0);
        expect(state.chat_metadata).toEqual({});
    });

    test('clearChat aborts without clearing when isCurrent returns false after saving itemized prompts', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'keep me', is_user: true });
        const result = await controller.clearChat({ clearData: true, isCurrent: () => false });

        expect(result).toBeNull();
        expect(host.saveItemizedPrompts).toHaveBeenCalledTimes(1);
        expect(state.chat).toHaveLength(1);
        expect(state.chat_metadata).toEqual({ integrity: 'init-int' });
    });

    test('deleteLastMessage pops final message, removes DOM row, settles floor state, and emits MESSAGE_DELETED', async () => {
        const { controller, state, chatElement } = createHarness();
        state.chat.push(
            { mes: 'user turn', is_user: true, is_system: false },
            { mes: 'assistant reply', is_user: false, is_system: false },
        );
        chatElement.append({ attrs: { mesid: '0' }, removed: false });
        chatElement.append({ attrs: { mesid: '1' }, removed: false });

        await controller.deleteLastMessage();

        expect(state.chat).toHaveLength(1);
        expect(chatElement.__record.childrenList).toHaveLength(1);
        const delEvent = emitted.find((e) => e.type === event_types.MESSAGE_DELETED);
        expect(delEvent).toEqual({
            type: event_types.MESSAGE_DELETED,
            args: [
                1,
                {
                    kind: 'delete',
                    deletedFromIndex: 1,
                    deletedPlayableSeqFrom: 2,
                    deletedPlayableSeqTo: 2,
                    deletedAssistantSeqFrom: 1,
                    deletedAssistantSeqTo: 1,
                },
            ],
        });
    });

    test('getMessageDeletionStartId walks back across preceding tool-invocation summaries unless disabled', () => {
        const { controller, state } = createHarness();
        state.chat.push(
            { mes: 'user', is_user: true, is_system: false },
            { mes: 'tool1', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'tool2', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'reply', is_user: false, is_system: false },
        );

        expect(controller.getMessageDeletionStartId(3, true)).toBe(1);
        expect(controller.getMessageDeletionStartId(3, false)).toBe(3);
        expect(controller.getMessageDeletionStartId(0, true)).toBe(0);
    });

    test('deleteMessage removes tool-call span, forces saveChatConditional on patch failure, clears edit id, and emits MESSAGE_DELETED', async () => {
        const { controller, host, state, chatElement } = createHarness({
            patchChatMessages: jest.fn(async () => false),
        });
        state.chat.push(
            { mes: 'user', is_user: true, is_system: false },
            { mes: 'tool', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'reply', is_user: false, is_system: false },
        );
        state.this_edit_mes_id = 2;
        chatElement.append({ attrs: { mesid: '0' }, length: 1, removed: false });
        chatElement.append({ attrs: { mesid: '1' }, length: 1, removed: false });
        chatElement.append({ attrs: { mesid: '2' }, length: 1, removed: false });

        await controller.deleteMessage(2, undefined, false, true);

        expect(state.chat).toHaveLength(1);
        expect(state.chat_metadata.tainted).toBe(true);
        expect(host.deleteItemizedPromptForMessage).toHaveBeenCalledWith(2);
        expect(host.deleteItemizedPromptForMessage).toHaveBeenCalledWith(1);
        expect(host.patchChatMessages).toHaveBeenCalledWith([
            { op: 'remove', path: '/2' },
            { op: 'remove', path: '/1' },
        ]);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(state.this_edit_mes_id).toBeUndefined();
        expect(host.refreshSwipeButtons).toHaveBeenCalledTimes(1);
        const delEvent = emitted.find((e) => e.type === event_types.MESSAGE_DELETED);
        expect(delEvent.args).toEqual([
            1,
            {
                kind: 'delete',
                deletedFromIndex: 1,
                deletedPlayableSeqFrom: 2,
                deletedPlayableSeqTo: 2,
                deletedAssistantSeqFrom: 1,
                deletedAssistantSeqTo: 1,
            },
        ]);
    });

    test('deleteMessage validates swipe index bounds and delegates swipe-only deletion to deleteSwipe', async () => {
        const { controller, host, state, chatElement } = createHarness();
        state.chat.push({ mes: 'reply', is_user: false, is_system: false, swipes: ['a', 'b'] });
        chatElement.append({ attrs: { mesid: '0' }, length: 1, removed: false });

        await expect(controller.deleteMessage(0, -1)).rejects.toThrow('Swipe index cannot be negative');
        await expect(controller.deleteMessage(0, 2)).rejects.toThrow('Swipe index out of bounds');

        await controller.deleteMessage(0, 1);
        expect(host.deleteSwipe).toHaveBeenCalledWith(1, 0);
    });

    test('getChat loads empty chat with alternate greetings, saves, extracts message 0, emits lifecycle events', async () => {
        const { controller, host, state } = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { new_chat: true } })),
            getCharacterAlternateGreetings: jest.fn(() => ['Alt greeting 1']),
        });

        await controller.getChat();

        expect(state.chat).toHaveLength(1);
        expect(state.chat[0].mes).toBe('Hello from Alice');
        expect(state.chat[0].swipes).toEqual(['Hello from Alice', 'Alt greeting 1']);
        expect(state.chat_metadata.integrity).toBe('generated-uuid');
        expect(host.maybeApplyCharacterBoundPreset).toHaveBeenCalledWith({ preserveSelectionForSameContext: true });
        expect(host.autoSelectPreset).toHaveBeenCalledTimes(1);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(host.extractMessageById).toHaveBeenCalledWith(0);
        expect(host.loadItemizedPrompts).toHaveBeenCalledWith('Alice - Initial');
        expect(host.printMessages).toHaveBeenCalledTimes(1);
        expect(host.select_selected_character).toHaveBeenCalledWith('0');
        expect(emitted.map((e) => e.type)).toEqual([
            event_types.CHAT_CHANGED,
            event_types.CHAT_CREATED,
            event_types.MESSAGE_RECEIVED,
            event_types.CHARACTER_MESSAGE_RENDERED,
            event_types.CHAT_LOADED,
        ]);
    });

    test('getChat protects existing data on corrupted response and surfaces error toast on unexpected payload', async () => {
        const corruptedHarness = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { corrupted: true } })),
        });
        corruptedHarness.state.chat.push({ mes: 'existing' });
        await corruptedHarness.controller.getChat();
        expect(corruptedHarness.state.chat).toHaveLength(1);
        expect(corruptedHarness.toastr.error).toHaveBeenCalledWith(
            'Chat data is corrupted. Reload the page to retry.',
            'Chat load failed',
        );

        const unexpectedHarness = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { unexpected: true } })),
        });
        await unexpectedHarness.controller.getChat();
        expect(unexpectedHarness.coordinator.isChatTransitionInProgress()).toBe(false);
        expect(unexpectedHarness.toastr.error).toHaveBeenCalledWith(
            'Chat could not be loaded. Reload the page to retry.',
            'Chat load failed',
        );
    });

    test('openCharacterChat normalizes .jsonl suffix, updates pointer, loads chat, and syncs remote name', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: { integrity: 'loaded-int' } }, { mes: 'hi', is_user: true }] });
            }
            if (url === '/api/characters/merge-attributes') {
                return makeResponse({ jsonData: { ok: true } });
            }
            if (String(url).includes('/api/bootstrap/metadata')) {
                return makeResponse({ jsonData: { account: 'default' } });
            }
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state, $ } = createHarness({ fetch: fetchMock });

        const opened = await controller.openCharacterChat('Saved Chat.jsonl');

        expect(opened).toBe(true);
        expect(state.characters[0].chat).toBe('Saved Chat');
        expect($('#selected_chat_pole').val()).toBe('Saved Chat');
        expect(host.confirmChatSwitchGuard).toHaveBeenCalledWith({ skipConfirmation: false });
        expect(host.waitForChatSwitchAvailability).toHaveBeenCalledTimes(1);
        expect(state.chat).toEqual([{ mes: 'hi', is_user: true }]);
        expect(state.chat_metadata).toEqual({ integrity: 'loaded-int' });
        const mergeCall = fetchMock.mock.calls.find(([url]) => url === '/api/characters/merge-attributes');
        expect(mergeCall).toBeTruthy();
        expect(JSON.parse(mergeCall[1].body)).toMatchObject({
            avatar: 'alice.png',
            chat: 'Saved Chat',
        });
    });

    test('regenerateFirstCharacterMessageIfNeeded updates untainted first message and respects tainted/isNewChat guards', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'Old greeting', is_user: false, is_system: false });
        state.chat_metadata.tainted = false;

        expect(await controller.regenerateFirstCharacterMessageIfNeeded({ isNewChat: true })).toBe(false);
        state.chat_metadata.tainted = true;
        expect(await controller.regenerateFirstCharacterMessageIfNeeded()).toBe(false);

        state.chat_metadata.tainted = false;
        expect(await controller.refreshFirstMessageOnEmptyCharacterChat()).toBe(true);
        expect(state.chat[0].mes).toBe('Hello from Alice');
        expect(host.extractMessageById).toHaveBeenCalledWith(0);
        expect(host.printMessages).toHaveBeenCalledTimes(1);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
    });

    test('doNewChat guards create mode and creates plus deletes old solo chat when deleteCurrentChat is true', async () => {
        const createHarnessObj = createHarness();
        createHarnessObj.state.menu_type = 'create';
        expect(await createHarnessObj.controller.doNewChat()).toBe(false);

        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') return makeResponse({ jsonData: { new_chat: true } });
            if (url === '/api/characters/merge-attributes') return makeResponse({ jsonData: { ok: true } });
            if (url === '/api/chats/delete-atomic') return makeResponse({ jsonData: { ok: true } });
            if (String(url).includes('/api/bootstrap/metadata')) return makeResponse({ jsonData: { account: 'default' } });
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state } = createHarness({ fetch: fetchMock });
        const result = await controller.doNewChat({ deleteCurrentChat: true, skipSwitchGuard: true });

        expect(result).toBe(true);
        expect(host.saveChatInternal).toHaveBeenCalledTimes(1);
        expect(host.finishActiveChatSaveContext).toHaveBeenCalledTimes(1);
        expect(state.characters[0].chat).toBe('Alice - 2026-12-20@10h00m00s');
        const deleteCall = fetchMock.mock.calls.find(([url]) => url === '/api/chats/delete-atomic');
        expect(deleteCall).toBeTruthy();
        expect(JSON.parse(deleteCall[1].body).chatFile).toBe('Alice - Initial');
    });

    test('doNewChat closes chat transition when the active character disappears during clearChat', async () => {
        const { controller, coordinator, host, state } = createHarness();
        host.saveItemizedPrompts.mockImplementationOnce(async () => {
            state.characters.length = 0;
        });

        await controller.doNewChat({ skipSwitchGuard: true });

        expect(coordinator.isChatTransitionInProgress()).toBe(false);
    });

    test('closeCurrentChat resets selection, metadata, edit state, and emits CHAT_CHANGED', async () => {
        const { controller, host, state, $ } = createHarness();
        state.this_edit_mes_id = 3;
        $('#avatar_url_pole').val('alice.png');
        $('#rm_button_selected_ch h2').text('Alice');

        const closed = await controller.closeCurrentChat({ skipSwitchGuard: true });

        expect(closed).toBe(true);
        expect(host.cancelDebounce).toHaveBeenCalledWith(state.saveCharacterDebounced);
        expect($('#avatar_url_pole').val()).toBe('');
        expect(state.this_chid).toBeUndefined();
        expect(state.name2).toBe('');
        expect(state.this_edit_mes_id).toBeUndefined();
        expect(state.chat_metadata).toEqual({});
        expect(state.selected_button).toBe('characters');
        expect(host.select_rm_characters).toHaveBeenCalledTimes(1);
        expect(emitted.some((e) => e.type === event_types.CHAT_CHANGED)).toBe(true);
    });

    test('newAssistantChat delegates permanent chats and initializes temporary assistant chats cleanly', async () => {
        const { controller, host, state } = createHarness();

        expect(await controller.newAssistantChat({ temporary: false, skipSwitchGuard: true })).toBe(true);
        expect(host.openPermanentAssistantChat).toHaveBeenCalledWith({ skipSwitchGuard: true });

        state.chat.push({ mes: 'old' });
        expect(await controller.newAssistantChat({ temporary: true, skipSwitchGuard: true })).toBe(true);
        expect(state.this_chid).toBeUndefined();
        expect(state.name2).toBe('Assistant');
        expect(state.chat).toHaveLength(0);
        expect(state.chat_metadata).toEqual({});
        expect(host.sendSystemMessage).toHaveBeenCalledWith('assistant_note');
    });

    test('updateRemoteChatName rolls back on write failure and isolates post-write cache invalidation errors', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // Case 1: Read-only CharacterWriteError rolls back local chat name and notifies user
            const roFetch = jest.fn(async () => makeResponse({
                ok: false,
                status: 503,
                jsonData: { error: 'storage_read_only' },
            }));
            const roHarness = createHarness({ fetch: roFetch });
            await roHarness.controller.updateRemoteChatName('0', 'New Name');
            expect(roHarness.state.characters[0].chat).toBe('Alice - Initial');
            expect(roHarness.toastr.error).toHaveBeenCalledWith('Storage is currently read-only.');

            // Case 2: Non-HTTP error rolls back and rethrows
            const netErr = new TypeError('network down');
            const netHarness = createHarness({ fetch: jest.fn(async () => { throw netErr; }) });
            await expect(netHarness.controller.updateRemoteChatName('0', 'New Name')).rejects.toBe(netErr);
            expect(netHarness.state.characters[0].chat).toBe('Alice - Initial');

            // Case 3: Write succeeds, cache invalidation throws -> keeps New Name and does not throw
            const writeOkFetch = jest.fn(async () => makeResponse({ ok: true, jsonData: { ok: true } }));
            globalThis.fetch = jest.fn(async () => {
                throw new Error('bootstrap unavailable');
            });
            const invHarness = createHarness({ fetch: writeOkFetch });
            await expect(invHarness.controller.updateRemoteChatName('0', 'Committed Name')).resolves.toBeUndefined();
            expect(invHarness.state.characters[0].chat).toBe('Committed Name');
            expect(consoleErrorSpy).toHaveBeenCalledWith(
                'Failed to invalidate character resource cache for "alice.png":',
                expect.any(Error),
            );
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    test('getChatsFromFiles, getPastCharacterChats, getCurrentChatDetails, and displayPastChats handle solo and group payloads', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: {} }, { mes: 'hello' }] });
            }
            if (url === '/api/chats/group/get') {
                return makeResponse({ jsonData: [{ mes: 'group hello' }] });
            }
            if (url === '/api/characters/chats') {
                return makeResponse({
                    jsonData: {
                        a: { file_name: 'a.jsonl' },
                        b: { file_name: 'b.jsonl' },
                    },
                });
            }
            if (url === '/api/chats/search') {
                return makeResponse({
                    jsonData: [
                        { file_name: 'b.jsonl', file_size: '1 KB', message_count: 2, preview_message: 'prev', last_mes: 100 },
                    ],
                });
            }
            return makeResponse({ jsonData: [] });
        });

        const { controller, host, state } = createHarness({ fetch: fetchMock });

        const soloChats = await controller.getChatsFromFiles({ one: { file_name: 'one.jsonl' } }, false);
        expect(soloChats).toEqual({ 'one.jsonl': [{ mes: 'hello' }] });

        const groupChats = await controller.getChatsFromFiles({ g1: { file_name: 'g1' } }, true);
        expect(groupChats).toEqual({ g1: [{ mes: 'group hello' }] });

        const past = await controller.getPastCharacterChats(0);
        expect(past).toEqual([{ file_name: 'b.jsonl' }, { file_name: 'a.jsonl' }]);

        expect(controller.getCurrentChatDetails()).toEqual({
            sessionName: 'Alice - Initial',
            group: null,
            characterName: 'Alice',
            avatarImgURL: '/thumb/avatar/alice.png',
        });

        state.groups.push({ id: 'grp-1', name: 'Party', chat_id: 'grp-chat', avatar_url: '/grp.png' });
        state.selected_group = 'grp-1';
        expect(controller.getCurrentChatDetails()).toEqual({
            sessionName: 'grp-chat',
            group: state.groups[0],
            characterName: 'Party',
            avatarImgURL: '/grp.png',
        });

        await controller.displayPastChats(['b.jsonl']);
        expect(host.addChatBackupsBrowser).toHaveBeenCalledTimes(1);
        expect(host.setTimeout).toHaveBeenCalledTimes(1);
        expect(host.flashHighlight).toHaveBeenCalledTimes(1);
    });

    test('replaceCurrentChat and reloadCurrentChatUnsafe preserve transition and neutral reload flows', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/characters/chats') {
                return makeResponse({ jsonData: [{ file_name: 'picked.jsonl', last_mes: 50 }] });
            }
            if (url === '/api/characters/merge-attributes') {
                return makeResponse({ jsonData: { ok: true } });
            }
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: {} }, { mes: 'reloaded' }] });
            }
            if (String(url).includes('/api/bootstrap/metadata')) {
                return makeResponse({ jsonData: { account: 'default' } });
            }
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state } = createHarness({ fetch: fetchMock });
        await controller.replaceCurrentChat();
        expect(state.characters[0].chat).toBe('picked');
        expect(state.chat).toEqual([{ mes: 'reloaded' }]);

        state.this_chid = undefined;
        await controller.reloadCurrentChatUnsafe();
        expect(host.preserveNeutralChat).toHaveBeenCalledTimes(1);
        expect(host.resetChatState).toHaveBeenCalledTimes(1);
        expect(host.restoreNeutralChat).toHaveBeenCalledTimes(1);
        expect(host.loadCharacters).toHaveBeenCalledTimes(1);
        expect(host.refreshSwipeButtons).toHaveBeenCalledTimes(1);
    });

    test('renameChat updates character pointer and emits CHAT_RENAMED', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/rename-atomic') {
                return makeResponse({
                    jsonData: { sanitizedFileName: 'Renamed Chat', updatedCharacterChat: 'Renamed Chat' },
                });
            }
            return makeResponse({ jsonData: {} });
        });
        const { controller, host, state } = createHarness({ fetch: fetchMock });

        const outcome = await controller.renameChat('Alice - Initial', 'Renamed Chat');
        expect(outcome).toEqual({ ok: true });
        expect(state.characters[0].chat).toBe('Renamed Chat');
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(emitted.some((e) => e.type === event_types.CHAT_RENAMED)).toBe(true);
    });
});
