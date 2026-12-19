import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    OVERSWIPE_BEHAVIOR,
    SWIPE_DIRECTION,
    SWIPE_SOURCE,
    SWIPE_STATE,
} from '../../public/scripts/constants.js';
import {
    PER_SWIPE_EXTRA_FIELDS,
    clearPerSwipeExtraFields,
    createSwipeController,
    ensureSwipes,
    formatSwipeCounter,
} from '../../public/scripts/chats/swipe-controller.js';
import { eventSource, event_types } from '../../public/scripts/events.js';
import { createFloorStateWithDeps } from '../../public/scripts/floor-state.js';

function createFakeElement(tag = 'div', attrs = {}) {
    const classes = new Set();
    const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
    const props = new Map();
    const children = [];
    const descendants = new Map();
    const styleProps = new Map();

    const el = {
        tagName: tag.toUpperCase(),
        scrollHeight: 120,
        offsetWidth: 320,
        dataset: {},
        textContent: '',
        innerHTML: '',
        style: {
            setProperty(name, value) { styleProps.set(name, String(value)); },
            getPropertyValue(name) { return styleProps.get(name) ?? ''; },
        },
        classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
                if (shouldAdd) classes.add(name);
                else classes.delete(name);
                return shouldAdd;
            },
        },
        getAttribute: (name) => attrMap.has(name) ? attrMap.get(name) : null,
        setAttribute: (name, value) => attrMap.set(name, String(value)),
        removeAttribute: (name) => attrMap.delete(name),
        hasAttribute: (name) => attrMap.has(name),
        getProp: (name) => props.get(name),
        setProp: (name, value) => props.set(name, value),
        getChildren: () => children,
        addChild: (child) => children.push(child),
        setDescendant: (selector, node) => descendants.set(selector, node),
        getDescendant: (selector) => descendants.get(selector) ?? null,
        getAnimations: () => [],
        getBoundingClientRect: () => ({ top: 100, bottom: 220, height: 120 }),
        closest: (selector) => {
            if (selector === '.mes' && classes.has('mes')) return el;
            return null;
        },
        visible: true,
        _classes: classes,
        _styleProps: styleProps,
        _attrs: attrMap,
        _props: props,
    };
    return el;
}

function wrapElements(items, { scrollTop = 0, height = 600, scrollHeight = 600 } = {}) {
    const list = items.filter(Boolean);
    const jq = {
        length: list.length,
        get: (idx) => list[idx],
        first: () => wrapElements(list.length ? [list[0]] : []),
        last: () => wrapElements(list.length ? [list[list.length - 1]] : []),
        children: (selector) => {
            const matched = [];
            for (const el of list) {
                for (const child of el.getChildren?.() ?? []) {
                    if (matchesSelector(child, selector)) matched.push(child);
                }
            }
            return wrapElements(matched);
        },
        filter: (selectorOrFn) => {
            if (typeof selectorOrFn === 'function') {
                return wrapElements(list.filter((el, idx) => selectorOrFn(idx, el)));
            }
            return wrapElements(list.filter((el) => matchesSelector(el, selectorOrFn)));
        },
        find: (selector) => {
            if (selector === '.last_mes .swipes-counter') {
                const matched = [];
                for (const el of list) {
                    for (const child of el.getChildren?.() ?? []) {
                        if (child.classList.contains('last_mes')) {
                            const counter = child.getDescendant?.('.swipes-counter');
                            if (counter) matched.push(counter);
                        }
                    }
                }
                return wrapElements(matched);
            }
            const matched = [];
            for (const el of list) {
                const node = el.getDescendant?.(selector);
                if (node) matched.push(node);
            }
            return wrapElements(matched);
        },
        each: (fn) => {
            list.forEach((el, idx) => fn(idx, el));
            return jq;
        },
        text: (val) => {
            if (val === undefined) return list[0]?.textContent ?? '';
            list.forEach((el) => { el.textContent = String(val); });
            return jq;
        },
        html: (val) => {
            if (val === undefined) return list[0]?.innerHTML ?? '';
            list.forEach((el) => { el.innerHTML = String(val); });
            return jq;
        },
        prop: (name, val) => {
            if (val === undefined) {
                if (name === 'scrollHeight') return scrollHeight;
                return list[0]?.getProp?.(name);
            }
            list.forEach((el) => el.setProp?.(name, val));
            return jq;
        },
        attr: (name, val) => {
            if (val === undefined) return list[0]?.getAttribute?.(name) ?? undefined;
            list.forEach((el) => {
                if (val === null) el.removeAttribute?.(name);
                else el.setAttribute?.(name, val);
            });
            return jq;
        },
        removeAttr: (name) => {
            list.forEach((el) => el.removeAttribute?.(name));
            return jq;
        },
        addClass: (cls) => {
            list.forEach((el) => cls.split(/\s+/).filter(Boolean).forEach((c) => el.classList.add(c)));
            return jq;
        },
        removeClass: (cls) => {
            list.forEach((el) => cls.split(/\s+/).filter(Boolean).forEach((c) => el.classList.remove(c)));
            return jq;
        },
        toggleClass: (cls, force) => {
            list.forEach((el) => el.classList.toggle(cls, force));
            return jq;
        },
        toggle: (show) => {
            list.forEach((el) => { el.visible = Boolean(show); });
            return jq;
        },
        width: () => 300,
        height: () => height,
        outerHeight: () => height,
        scrollTop: (val) => {
            if (val === undefined) return scrollTop;
            scrollTop = val;
            return jq;
        },
        css: () => jq,
        is: (other) => other?.length > 0 && list.some((el) => el === other[0]),
        animate: (_props, opts = {}) => {
            if (typeof opts?.progress === 'function') opts.progress();
            if (typeof opts?.complete === 'function') opts.complete();
            return jq;
        },
        promise: () => Promise.resolve(),
    };
    list.forEach((el, idx) => { jq[idx] = el; });
    return jq;
}

function matchesSelector(el, selector) {
    if (!el || !selector) return false;
    const mesidMatch = selector.match(/^\[mesid="(\d+)"\]$/);
    if (mesidMatch) return el.getAttribute('mesid') === mesidMatch[1];
    if (selector === '.mes') return el.classList.contains('mes');
    if (selector === '.mes[mesid]') return el.classList.contains('mes') && el.hasAttribute('mesid');
    if (selector === '.mes_block, .mesAvatarWrapper') return el.classList.contains('mes_block') || el.classList.contains('mesAvatarWrapper');
    return false;
}

function createMessageDom(mesId, { isLast = false } = {}) {
    const mes = createFakeElement('div', { mesid: mesId });
    mes.classList.add('mes');
    if (isLast) mes.classList.add('last_mes');

    const mesBlock = createFakeElement('div');
    mesBlock.classList.add('mes_block');
    const mesText = createFakeElement('div');
    const mesTimer = createFakeElement('div');
    const tokenCounter = createFakeElement('div');
    const swipeCounter = createFakeElement('div');
    const swipePicker = createFakeElement('div');

    mes.addChild(mesBlock);
    mes.setDescendant('.mes_block .mes_text', mesText);
    mes.setDescendant('.mes_text', mesText);
    mes.setDescendant('.mes_timer', mesTimer);
    mes.setDescendant('.tokenCounterDisplay', tokenCounter);
    mes.setDescendant('.swipes-counter', swipeCounter);
    mes.setDescendant('.mes_swipe_picker', swipePicker);

    return { mes, mesBlock, mesText, mesTimer, tokenCounter, swipeCounter, swipePicker };
}

function createInMemoryFloorState(state, namespace = 'swipe_test', { onReadLog } = {}) {
    const store = new Map();
    const deps = {
        getChatState: async (ns) => {
            if (onReadLog) onReadLog(ns);
            return { ok: true, state: store.has(ns) ? structuredClone(store.get(ns)) : null };
        },
        updateChatState: async (ns, valueOrUpdater) => {
            const current = store.has(ns) ? structuredClone(store.get(ns)) : null;
            const next = typeof valueOrUpdater === 'function' ? valueOrUpdater(current) : valueOrUpdater;
            store.set(ns, structuredClone(next));
            return { ok: true, state: structuredClone(next) };
        },
        deleteChatState: async (ns) => {
            store.delete(ns);
            return { ok: true };
        },
        buildObjectPatchOperationsAsync: async () => [],
        getChat: () => state.chat,
        getCurrentChatId: () => 'chat-1',
    };
    const instance = createFloorStateWithDeps({ namespace }, deps);
    return { instance, store };
}

function createSwipeHarness(overrides = {}) {
    const body = createFakeElement('body');
    const documentElement = createFakeElement('html');
    const chatContainer = createFakeElement('div');
    const chatElement = wrapElements([chatContainer]);
    const messageDoms = [];

    const state = {
        chat: [],
        chat_metadata: { tainted: false },
        swipes: true,
        swipesHidden: false,
        swipeState: SWIPE_STATE.NONE,
        this_edit_mes_id: undefined,
        lastSwipeInfo: { now: 0, direction: SWIPE_DIRECTION.RIGHT },
        recentSwipes: 0,
        animation_duration: 120,
        is_send_press: false,
        streamingProcessor: null,
        isGenerating: false,
        isStreamingEnabled: false,
        isHordeBlocked: false,
        power_user: {
            auto_scroll_chat_to_bottom: false,
            message_token_count_enabled: false,
        },
        canOpenPicker: false,
        canJumpPicker: false,
        patchResult: true,
        ...overrides,
    };

    function mountMessageDom(mesId, opts) {
        const dom = createMessageDom(mesId, opts);
        chatContainer.addChild(dom.mes);
        messageDoms[mesId] = dom;
        return dom;
    }

    const fakeToastr = {
        warning: jest.fn(),
        error: jest.fn(),
        info: jest.fn(),
    };
    const fakeDocument = {
        body,
        documentElement,
    };
    let fakeNow = 1000;
    const fakePerformance = {
        now: () => fakeNow,
    };
    const fakeJQuery = jest.fn((target) => {
        if (target === 'body') return wrapElements([body]);
        return wrapElements(target ? [target] : []);
    });

    const host = {
        $: fakeJQuery,
        toastr: fakeToastr,
        document: fakeDocument,
        performance: fakePerformance,
        INTERACTABLE_CONTROL_CLASS: 'interactable',
        Popup: { show: { confirm: jest.fn(async () => 1) } },
        getChat: () => state.chat,
        getChatMetadata: () => state.chat_metadata,
        getChatElement: () => chatElement,
        getSwipesEnabled: () => state.swipes,
        getSwipesHidden: () => state.swipesHidden,
        setSwipesHidden: (v) => { state.swipesHidden = v; },
        getSwipeState: () => state.swipeState,
        setSwipeState: (v) => { state.swipeState = v; },
        getThisEditMesId: () => state.this_edit_mes_id,
        getLastSwipeInfo: () => state.lastSwipeInfo,
        setLastSwipeInfo: (v) => { state.lastSwipeInfo = v; },
        getRecentSwipes: () => state.recentSwipes,
        setRecentSwipes: (v) => { state.recentSwipes = v; },
        getAnimationDuration: () => state.animation_duration,
        getIsSendPress: () => state.is_send_press,
        setIsSendPress: (v) => { state.is_send_press = v; },
        getStreamingProcessor: () => state.streamingProcessor,
        getPowerUser: () => state.power_user,
        isGenerating: () => state.isGenerating,
        isStreamingEnabled: () => state.isStreamingEnabled,
        isHordeGenerationNotAllowed: () => state.isHordeBlocked,
        canOpenSwipePickerForMessage: jest.fn(() => state.canOpenPicker),
        canJumpToSwipeForMessage: jest.fn(() => state.canJumpPicker),
        clamp: (val, min, max) => Math.max(min, Math.min(max, val)),
        createTimeout: (_ms, msg = '') => Promise.reject(new Error(msg)),
        shakeElement: jest.fn(),
        saveChatDebounced: jest.fn(),
        cancelDebouncedChatSave: jest.fn(),
        patchChatMessages: jest.fn(async () => state.patchResult),
        saveChatConditional: jest.fn(async () => {}),
        redisplayChat: jest.fn(async () => {}),
        reloadCurrentChat: jest.fn(async () => {}),
        scrollChatToBottom: jest.fn(),
        updateReasoningUI: jest.fn(),
        addOneMessage: jest.fn(),
        getTokenCountAsync: jest.fn(async () => 17),
        appendMediaToMessage: jest.fn(),
        Generate: jest.fn(async () => {}),
        closeMessageEditor: jest.fn(),
        unblockGeneration: jest.fn(),
    };

    const controller = createSwipeController(host);
    return {
        controller,
        host,
        state,
        body,
        documentElement,
        chatElement,
        messageDoms,
        mountMessageDom,
        fakeToastr,
        fakeJQuery,
        setNow: (ms) => { fakeNow = ms; },
    };
}

const activeEventCleanups = [];
const activeFloorStates = [];
let prevLocalStorage;

beforeEach(() => {
    prevLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: { getItem: () => null },
    });
});

afterEach(() => {
    while (activeEventCleanups.length) {
        const cleanup = activeEventCleanups.pop();
        cleanup();
    }
    while (activeFloorStates.length) {
        const fs = activeFloorStates.pop();
        fs.destroy();
    }
    if (prevLocalStorage === undefined) {
        delete globalThis.localStorage;
    } else {
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            writable: true,
            value: prevLocalStorage,
        });
    }
    jest.restoreAllMocks();
});

function trackListener(event, handler) {
    eventSource.on(event, handler);
    activeEventCleanups.push(() => eventSource.removeListener(event, handler));
}

describe('PER_SWIPE_EXTRA_FIELDS and clearPerSwipeExtraFields', () => {
    test('exports the exact 11 per-swipe extra fields', () => {
        expect(PER_SWIPE_EXTRA_FIELDS).toEqual([
            'token_count',
            'reasoning',
            'reasoning_duration',
            'reasoning_signature',
            'reasoning_blocks',
            'reasoning_details',
            'native_parts',
            'native_content_blocks',
            'responses_output_items',
            'citations',
            'finish_reason',
        ]);
    });

    test('deletes all 11 fields in delete mode (default) and preserves unrelated fields', () => {
        const extra = {
            token_count: 123,
            reasoning: 'chain',
            reasoning_duration: 45,
            reasoning_signature: 'sig',
            reasoning_blocks: [{ type: 'thinking' }],
            reasoning_details: [{ id: 1 }],
            native_parts: [{ text: 'p' }],
            native_content_blocks: [{ type: 'text' }],
            responses_output_items: [{ id: 'out' }],
            citations: [{ url: 'https://example.com' }],
            finish_reason: 'stop',
            display_text: 'keep me',
            custom_flag: true,
        };

        clearPerSwipeExtraFields(extra);
        for (const field of PER_SWIPE_EXTRA_FIELDS) {
            expect(Object.prototype.hasOwnProperty.call(extra, field)).toBe(false);
        }
        expect(extra.display_text).toBe('keep me');
        expect(extra.custom_flag).toBe(true);
    });

    test('empties reasoning and deletes the other 10 fields in empty mode', () => {
        const extra = {
            token_count: 123,
            reasoning_duration: 45,
            reasoning_signature: 'sig',
            reasoning_blocks: [{ type: 'thinking' }],
            reasoning_details: [{ id: 1 }],
            native_parts: [{ text: 'p' }],
            native_content_blocks: [{ type: 'text' }],
            responses_output_items: [{ id: 'out' }],
            citations: [{ url: 'https://example.com' }],
            finish_reason: 'stop',
            custom_flag: 'keep',
        };

        clearPerSwipeExtraFields(extra, { reasoningMode: 'empty' });
        expect(extra.reasoning).toBe('');
        for (const field of PER_SWIPE_EXTRA_FIELDS) {
            if (field === 'reasoning') continue;
            expect(Object.prototype.hasOwnProperty.call(extra, field)).toBe(false);
        }
        expect(extra.custom_flag).toBe('keep');
    });

    test('ignores non-object inputs and rejects unknown reasoningMode', () => {
        expect(() => clearPerSwipeExtraFields(null)).not.toThrow();
        expect(() => clearPerSwipeExtraFields(undefined)).not.toThrow();
        expect(() => clearPerSwipeExtraFields('text')).not.toThrow();
        expect(() => clearPerSwipeExtraFields({}, { reasoningMode: 'invalid' })).toThrow(RangeError);
    });
});

describe('ensureSwipes, syncMesToSwipe, and syncSwipeToMes', () => {
    test('ensureSwipes normalizes assistant messages and ignores user/small-system messages', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'trace').mockImplementation(() => {});

        expect(ensureSwipes(null)).toBe(false);
        expect(ensureSwipes({ is_user: true, mes: 'hi' })).toBe(false);
        expect(ensureSwipes({ extra: { isSmallSys: true }, mes: 'note' })).toBe(false);

        const message = { mes: 'hello', send_date: 't1', gen_started: 's1', gen_finished: 'f1' };
        expect(ensureSwipes(message)).toBe(true);
        expect(message.swipes).toEqual(['hello']);
        expect(message.swipe_id).toBe(0);
        expect(message.swipe_info).toEqual([
            { send_date: 't1', gen_started: 's1', gen_finished: 'f1', extra: {} },
        ]);
        expect(ensureSwipes(message)).toBe(false);

        message.swipes.push(42);
        message.swipe_info.push(null);
        expect(ensureSwipes(message)).toBe(true);
        expect(message.swipes[1]).toBe('');
        expect(message.swipe_info[1].send_date).toBe('t1');
    });

    test('syncMesToSwipe respects chat_metadata.tainted and avoids shared-object aliasing', () => {
        const { controller, state } = createSwipeHarness({ chat_metadata: { tainted: false } });
        expect(controller.syncMesToSwipe()).toBe(false);

        state.chat = [{
            mes: 'Edited greeting',
            send_date: 't2',
            gen_started: undefined,
            gen_finished: undefined,
            extra: { nested: { a: 1 } },
            swipes: ['Original {{user}} greeting'],
            swipe_id: 0,
            swipe_info: [{ send_date: 't1', gen_started: 'old-s', gen_finished: 'old-f', extra: {} }],
        }];

        expect(controller.syncMesToSwipe(0)).toBe(true);
        expect(state.chat[0].swipes[0]).toBe('Original {{user}} greeting');
        expect('gen_started' in state.chat[0].swipe_info[0]).toBe(false);
        expect('gen_finished' in state.chat[0].swipe_info[0]).toBe(false);

        state.chat[0].extra.nested.a = 999;
        expect(state.chat[0].swipe_info[0].extra.nested.a).toBe(1);

        state.chat_metadata.tainted = true;
        state.chat[0].mes = 'Tainted update';
        state.chat[0].gen_started = 's2';
        state.chat[0].gen_finished = 'f2';
        expect(controller.syncMesToSwipe(0)).toBe(true);
        expect(state.chat[0].swipes[0]).toBe('Tainted update');
        expect(state.chat[0].swipe_info[0].gen_started).toBe('s2');
        expect(state.chat[0].swipe_info[0].gen_finished).toBe('f2');
    });

    test('syncSwipeToMes supports targetMessage and chat lookup modes with full round-trip clone isolation', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { controller, state } = createSwipeHarness({ chat_metadata: { tainted: true } });

        const detached = {
            mes: 'stale',
            send_date: 'd0',
            swipes: ['alpha', 'beta'],
            swipe_id: 0,
        };
        expect(controller.syncSwipeToMes(null, 1, detached)).toBe(true);
        expect(detached.mes).toBe('beta');
        expect(detached.swipe_id).toBe(1);
        expect(detached.swipe_info).toHaveLength(2);
        expect(controller.syncSwipeToMes(null, -1, detached)).toBe(false);
        expect(controller.syncSwipeToMes(null, 9, detached)).toBe(false);

        state.chat = [{
            mes: 'one',
            send_date: 'd1',
            gen_started: 'gs1',
            gen_finished: 'gf1',
            extra: { tags: ['x'] },
            swipes: ['one', 'two'],
            swipe_id: 0,
            swipe_info: [
                { send_date: 'd1', gen_started: 'gs1', gen_finished: 'gf1', extra: { tags: ['x'] } },
                { send_date: 'd2', gen_started: 'gs2', gen_finished: 'gf2', extra: { tags: ['y'] } },
            ],
        }];

        expect(controller.syncSwipeToMes(0, 1)).toBe(true);
        expect(state.chat[0].mes).toBe('two');
        expect(state.chat[0].send_date).toBe('d2');
        expect(state.chat[0].extra.tags).toEqual(['y']);
        state.chat[0].extra.tags.push('mutated');
        expect(state.chat[0].swipe_info[1].extra.tags).toEqual(['y']);

        expect(controller.syncMesToSwipe(0)).toBe(true);
        expect(controller.syncSwipeToMes(0, 0)).toBe(true);
        expect(state.chat[0].mes).toBe('one');
        expect(state.chat[0].extra.tags).toEqual(['x']);
    });
});

describe('formatSwipeCounter and swipe eligibility/behavior helpers', () => {
    test('formatSwipeCounter formats counters with zero-width spaces around slash', () => {
        expect(formatSwipeCounter(NaN, NaN)).toBe('');
        expect(formatSwipeCounter(1, 3)).toBe('1\u200b/\u200b3');
        expect(formatSwipeCounter(NaN, 3)).toBe('?\u200b/\u200b3');
        expect(formatSwipeCounter(2, NaN)).toBe('2\u200b/\u200b?');
    });

    test('isSwipingAllowed, isMessageSwipeable, and getOverswipeBehavior evaluate all live flags', () => {
        const { controller, state } = createSwipeHarness();
        expect(controller.isSwipingAllowed()).toBe(false);

        state.chat = [
            { mes: 'greeting', is_user: false, swipes: ['greeting'], swipe_id: 0, swipe_info: [{ extra: {} }] },
        ];
        expect(controller.isSwipingAllowed()).toBe(true);
        expect(controller.isMessageSwipeable(0)).toBe(true);
        expect(controller.getOverswipeBehavior(0)).toBe(OVERSWIPE_BEHAVIOR.PRISTINE_GREETING);

        state.swipesHidden = true;
        expect(controller.isSwipingAllowed()).toBe(false);
        state.swipesHidden = false;
        state.isGenerating = true;
        expect(controller.isSwipingAllowed()).toBe(false);
        state.isGenerating = false;
        state.swipeState = SWIPE_STATE.SWIPING;
        expect(controller.isSwipingAllowed()).toBe(false);
        state.swipeState = SWIPE_STATE.NONE;

        state.this_edit_mes_id = 0;
        expect(controller.isMessageSwipeable(0)).toBe(false);
        state.this_edit_mes_id = undefined;
        state.swipeState = SWIPE_STATE.EDITING;
        expect(controller.isMessageSwipeable(0)).toBe(false);
        state.swipeState = SWIPE_STATE.NONE;

        state.chat.push({ mes: 'user msg', is_user: true });
        expect(controller.isMessageSwipeable(1)).toBe(false);
        expect(controller.getOverswipeBehavior(1)).toBe(OVERSWIPE_BEHAVIOR.LOOP);

        state.chat.push({ mes: 'reply', is_user: false, extra: { swipeable: false } });
        expect(controller.isMessageSwipeable(2)).toBe(false);
        expect(controller.getOverswipeBehavior(2)).toBe(OVERSWIPE_BEHAVIOR.NONE);

        state.chat[2].extra = { isSmallSys: true };
        expect(controller.isMessageSwipeable(2)).toBe(false);
        expect(controller.getOverswipeBehavior(2)).toBe(OVERSWIPE_BEHAVIOR.NONE);

        state.chat_metadata.tainted = true;
        state.chat[2].extra = {};
        expect(controller.isMessageSwipeable(2)).toBe(true);
        expect(controller.getOverswipeBehavior(2)).toBe(OVERSWIPE_BEHAVIOR.REGENERATE);

        state.chat[2].extra = { overswipe_behavior: OVERSWIPE_BEHAVIOR.EDIT_GENERATE };
        expect(controller.getOverswipeBehavior(2)).toBe(OVERSWIPE_BEHAVIOR.EDIT_GENERATE);
    });

    test('updateSwipeCounter, refreshSwipeButtons, showSwipeButtons, and hideSwipeButtons update DOM state', async () => {
        const { controller, state, body, mountMessageDom } = createSwipeHarness({
            canOpenPicker: true,
            canJumpPicker: true,
        });
        state.chat = [
            { mes: 'a', is_user: false, swipes: ['a', 'b'], swipe_id: 0, swipe_info: [{ extra: {} }, { extra: {} }] },
        ];
        const dom = mountMessageDom(0, { isLast: true });

        await controller.updateSwipeCounter(0);
        expect(dom.swipeCounter.textContent).toBe('1\u200b/\u200b2');
        expect(dom.swipeCounter.classList.contains('swipe-picker-enabled')).toBe(true);
        expect(dom.swipeCounter.classList.contains('interactable')).toBe(true);
        expect(dom.swipeCounter.getAttribute('role')).toBe('button');
        expect(dom.swipePicker.visible).toBe(true);

        controller.refreshSwipeButtons(false, true);
        expect(body.classList.contains('hideAllSwipeButtons')).toBe(false);
        expect(dom.mes.classList.contains('swipes_visible')).toBe(true);
        expect(dom.mes.classList.contains('fade')).toBe(true);

        controller.hideSwipeButtons({ hideCounters: true });
        expect(state.swipesHidden).toBe(true);
        expect(body.classList.contains('hideAllSwipeButtons')).toBe(true);
        expect(dom.swipeCounter.getProp('hidden')).toBe(true);

        controller.showSwipeButtons();
        expect(state.swipesHidden).toBe(false);
        expect(body.classList.contains('hideAllSwipeButtons')).toBe(false);
    });
});

describe('deleteSwipe', () => {
    test('guards invalid IDs, missing messages, and deleting the last swipe via dynamic toastr', async () => {
        const { controller, state, fakeToastr } = createSwipeHarness();
        await controller.deleteSwipe(-1, 0);
        expect(fakeToastr.warning).toHaveBeenCalledTimes(1);

        await controller.deleteSwipe(0, 0);
        expect(fakeToastr.warning).toHaveBeenCalledTimes(2);

        state.chat = [{ mes: 'only', swipes: ['only'], swipe_id: 0, swipe_info: [{ extra: {} }] }];
        await controller.deleteSwipe(0, 0);
        expect(fakeToastr.warning).toHaveBeenCalledTimes(3);

        // Dynamic globalThis.toastr lookup when host.toastr is absent.
        const dynamicToastr = { warning: jest.fn(), error: jest.fn(), info: jest.fn() };
        const prevToastr = globalThis.toastr;
        globalThis.toastr = dynamicToastr;
        try {
            const dynamicController = createSwipeController({
                getChat: () => state.chat,
                getChatMetadata: () => state.chat_metadata,
                clamp: (v, min, max) => Math.max(min, Math.min(max, v)),
            });
            await dynamicController.deleteSwipe(0, 0);
            expect(dynamicToastr.warning).toHaveBeenCalledTimes(1);
        } finally {
            globalThis.toastr = prevToastr;
        }
    });

    test('deletes non-active swipe, shifts swipe_id, settles floor-state before event, and falls back to saveChatConditional', async () => {
        const { controller, host, state, mountMessageDom } = createSwipeHarness({ patchResult: false });
        state.chat = [{
            mes: 'first',
            is_user: false,
            swipes: ['first', 'second', 'third'],
            swipe_id: 0,
            swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }],
        }];
        mountMessageDom(0, { isLast: true });

        const callOrder = [];
        let observeSettle = false;
        const { instance } = createInMemoryFloorState(state, 'delete_swipe_test', {
            onReadLog: () => {
                if (observeSettle) callOrder.push('settle');
            },
        });
        activeFloorStates.push(instance);

        await instance.patch([{ op: 'add', path: '/score', value: 10 }]);
        state.chat[0].swipe_id = 2;
        state.chat[0].mes = 'third';
        await instance.patch([{ op: 'add', path: '/active', value: 'third' }]);
        expect(await instance.getLogSize()).toBe(2);

        observeSettle = true;
        trackListener(event_types.MESSAGE_SWIPE_DELETED, (payload) => {
            callOrder.push(`event:${payload.messageId}:${payload.swipeId}:${payload.newSwipeId}`);
        });

        const newSwipeId = await controller.deleteSwipe(0, 0);
        observeSettle = false;
        expect(newSwipeId).toBe(1);
        expect(state.chat[0].swipes).toEqual(['second', 'third']);
        expect(state.chat[0].swipe_id).toBe(1);
        expect(state.chat_metadata.tainted).toBe(true);
        expect(await instance.getLogSize()).toBe(1);
        expect(await instance.get()).toEqual({ ok: true, state: { active: 'third' } });
        expect(callOrder).toEqual(['settle', 'event:0:0:1']);
        expect(host.saveChatDebounced).toHaveBeenCalledTimes(1);
        expect(host.patchChatMessages).toHaveBeenCalledWith([
            { op: 'replace', path: '/0', value: state.chat[0] },
        ]);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
    });
});

describe('swipe, swipe_left, and swipe_right', () => {
    test('navigates existing swipes, syncs live bindings, settles floor-state, and emits MESSAGE_SWIPED', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { controller, host, state, body, mountMessageDom, setNow } = createSwipeHarness();
        state.chat_metadata.tainted = true;
        state.chat = [{
            mes: 'v1 edited',
            is_user: false,
            send_date: 'd1',
            gen_started: 'gs1',
            gen_finished: 'gf1',
            extra: { display_text: 'drop', token_count: 10 },
            swipes: ['v1', 'v2'],
            swipe_id: 0,
            swipe_info: [
                { send_date: 'd1', gen_started: 'gs1', gen_finished: 'gf1', extra: { token_count: 10 } },
                { send_date: 'd2', gen_started: 'gs2', gen_finished: 'gf2', extra: { token_count: 20 } },
            ],
        }];
        mountMessageDom(0, { isLast: true });

        let logReadsDuringEvent = 0;
        let inSwipedEvent = false;
        const { instance } = createInMemoryFloorState(state, 'swipe_nav_test', {
            onReadLog: () => {
                if (inSwipedEvent) logReadsDuringEvent += 1;
            },
        });
        activeFloorStates.push(instance);
        await instance.patch([{ op: 'add', path: '/branch', value: 'v1' }]);
        expect(await instance.get()).toEqual({ ok: true, state: { branch: 'v1' } });

        const order = [];
        let observedDuringEvent = null;
        trackListener(event_types.MESSAGE_SWIPED, async (mesId, meta) => {
            order.push({ mesId, meta });
            inSwipedEvent = true;
            observedDuringEvent = await instance.get();
            inSwipedEvent = false;
        });

        setNow(1100);
        await controller.swipe_right(null, { source: SWIPE_SOURCE.BUTTON });

        expect(state.chat[0].swipes[0]).toBe('v1 edited');
        expect(state.chat[0].swipe_id).toBe(1);
        expect(state.chat[0].mes).toBe('v2');
        expect(state.chat[0].extra).toEqual({ token_count: 20 });
        expect(host.cancelDebouncedChatSave).toHaveBeenCalledTimes(1);
        expect(host.addOneMessage).toHaveBeenCalledWith(state.chat[0], {
            type: 'swipe',
            forceId: 0,
            scroll: true,
            showSwipes: false,
        });
        expect(logReadsDuringEvent).toBeGreaterThan(0);
        expect(observedDuringEvent).toEqual({ ok: true, state: {} });
        expect(order).toEqual([
            { mesId: 0, meta: { pendingGeneration: false, previousSwipeId: 0, nextSwipeId: 1 } },
        ]);
        expect(state.swipeState).toBe(SWIPE_STATE.NONE);
        expect(state.recentSwipes).toBe(1);
        expect(state.lastSwipeInfo).toEqual({ now: 1100, direction: SWIPE_DIRECTION.RIGHT });
        expect(body.dataset.swiping).toBeUndefined();
        expect(host.saveChatDebounced).toHaveBeenCalledTimes(1);

        // swipe_left returns to swipe 0 and resets recentSwipes on direction change.
        setNow(1200);
        await controller.swipe_left(null, { source: SWIPE_SOURCE.BUTTON });
        expect(state.chat[0].swipe_id).toBe(0);
        expect(state.chat[0].mes).toBe('v1 edited');
        expect(state.recentSwipes).toBe(1);
        expect(state.lastSwipeInfo).toEqual({ now: 1200, direction: SWIPE_DIRECTION.LEFT });
    });

    test('overswipe right regenerates with reasoningMode empty cleanup and sets is_send_press', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { controller, host, state, mountMessageDom } = createSwipeHarness();
        state.chat_metadata.tainted = true;
        state.chat = [{
            mes: 'previous reply',
            is_user: false,
            send_date: 'd1',
            gen_started: 'gs1',
            gen_finished: 'gf1',
            extra: {
                reasoning: 'old reasoning',
                reasoning_duration: 12,
                reasoning_signature: 'sig',
                reasoning_blocks: [{ type: 'thinking' }],
                reasoning_details: [{ id: 1 }],
                native_parts: [{ text: 'p' }],
                native_content_blocks: [{ type: 'text' }],
                responses_output_items: [{ id: 'out' }],
                citations: [{ url: 'https://example.com' }],
                finish_reason: 'stop',
                token_count: 55,
                display_text: 'remove me',
                keep_custom: 'yes',
            },
            swipes: ['previous reply'],
            swipe_id: 0,
            swipe_info: [{ send_date: 'd1', extra: { token_count: 55 } }],
        }];
        const dom = mountMessageDom(0, { isLast: true });

        let observedDraft = null;
        host.Generate.mockImplementation(async () => {
            observedDraft = structuredClone(state.chat[0]);
            state.chat[0].swipes.push('regenerated reply');
            state.chat[0].swipe_info.push({ send_date: 'd2', extra: {} });
            state.chat[0].mes = 'regenerated reply';
        });

        const emittedMeta = [];
        trackListener(event_types.MESSAGE_SWIPED, (mesId, meta) => {
            emittedMeta.push({ mesId, meta });
        });

        await controller.swipe(null, SWIPE_DIRECTION.RIGHT, { source: SWIPE_SOURCE.BUTTON });

        expect(state.chat[0].swipe_id).toBe(1);
        expect(observedDraft.mes).toBe('');
        expect(observedDraft.extra).toEqual({
            reasoning: '',
            keep_custom: 'yes',
        });
        expect(dom.mesText.innerHTML).toBe('...');
        expect(host.updateReasoningUI).toHaveBeenCalled();
        expect(host.appendMediaToMessage).toHaveBeenCalled();
        expect(state.is_send_press).toBe(true);
        expect(host.Generate).toHaveBeenCalledWith('swipe');
        expect(emittedMeta).toEqual([
            { mesId: 0, meta: { pendingGeneration: true, previousSwipeId: 0, nextSwipeId: 1 } },
        ]);
        expect(state.swipeState).toBe(SWIPE_STATE.NONE);
    });

    test('overswipe right on pristine greeting loops to swipe 0 without generating', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { controller, host, state, mountMessageDom } = createSwipeHarness({
            chat_metadata: { tainted: false },
        });
        state.chat = [{
            mes: 'hello',
            is_user: false,
            extra: {},
            swipes: ['hello', 'alt greeting'],
            swipe_id: 1,
            swipe_info: [{ extra: {} }, { extra: {} }],
        }];
        mountMessageDom(0, { isLast: true });

        await controller.swipe(null, SWIPE_DIRECTION.RIGHT, { source: SWIPE_SOURCE.BUTTON });
        expect(state.chat[0].swipe_id).toBe(0);
        expect(state.chat[0].mes).toBe('hello');
        expect(host.Generate).not.toHaveBeenCalled();
    });

    test('handles generating abort warning and horde block cleanly', async () => {
        const { controller, host, state, fakeToastr, mountMessageDom } = createSwipeHarness({
            isGenerating: true,
        });
        state.chat = [{
            mes: 'a',
            is_user: false,
            swipes: ['a'],
            swipe_id: 0,
            swipe_info: [{ extra: {} }],
        }];
        mountMessageDom(0, { isLast: true });

        await controller.swipe(null, SWIPE_DIRECTION.RIGHT, { source: SWIPE_SOURCE.BUTTON });
        expect(fakeToastr.warning).toHaveBeenCalledTimes(1);

        state.isGenerating = false;
        state.isHordeBlocked = true;
        await controller.swipe(null, SWIPE_DIRECTION.RIGHT, { source: SWIPE_SOURCE.BUTTON });
        expect(host.unblockGeneration).toHaveBeenCalledTimes(1);
        expect(state.swipeState).toBe(SWIPE_STATE.NONE);
    });
});
