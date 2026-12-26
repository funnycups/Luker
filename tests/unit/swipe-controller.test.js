// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    OVERSWIPE_BEHAVIOR,
    SWIPE_DIRECTION,
    SWIPE_STATE,
} from '../../public/scripts/constants.js';
import {
    PER_SWIPE_EXTRA_FIELDS,
    clearPerSwipeExtraFields,
    createSwipeController,
    ensureSwipes,
    formatSwipeCounter,
} from '../../public/scripts/chats/swipe-controller.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setChat,
    setChatMetadata,
    setLastSwipeInfo,
    setRecentSwipes,
    setSwipeState,
    setSwipesEnabled,
    setSwipesHidden,
    setThisEditMesId,
} from '../../public/scripts/state/index.js';

function createSwipeHarness(overrides = {}) {
    resetAllRuntimeStores();
    const initial = {
        chat: [],
        chat_metadata: { tainted: false },
        swipes: true,
        swipesHidden: false,
        swipeState: SWIPE_STATE.NONE,
        this_edit_mes_id: undefined,
        lastSwipeInfo: { now: 0, direction: SWIPE_DIRECTION.RIGHT },
        recentSwipes: 0,
        isGenerating: false,
        ...overrides,
    };

    setChat(initial.chat);
    setChatMetadata(initial.chat_metadata);
    setSwipesEnabled(initial.swipes);
    setSwipesHidden(initial.swipesHidden);
    setSwipeState(initial.swipeState);
    setThisEditMesId(initial.this_edit_mes_id);
    setLastSwipeInfo(initial.lastSwipeInfo);
    setRecentSwipes(initial.recentSwipes);

    const state = {
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get chat_metadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chat_metadata(v) { setChatMetadata(v); },
        get swipes() { return appRuntimeState.chatSession.swipes; },
        set swipes(v) { setSwipesEnabled(v); },
        get swipesHidden() { return appRuntimeState.chatSession.swipesHidden; },
        set swipesHidden(v) { setSwipesHidden(v); },
        get swipeState() { return appRuntimeState.chatSession.swipeState; },
        set swipeState(v) { setSwipeState(v); },
        get this_edit_mes_id() { return appRuntimeState.chatSession.this_edit_mes_id; },
        set this_edit_mes_id(v) { setThisEditMesId(v); },
        isGenerating: initial.isGenerating,
    };

    const controller = createSwipeController({
        isGenerating: () => state.isGenerating,
    });
    return { controller, state };
}

beforeEach(() => {
    resetAllRuntimeStores();
});

afterEach(() => {
    resetAllRuntimeStores();
    jest.restoreAllMocks();
});

describe('PER_SWIPE_EXTRA_FIELDS and clearPerSwipeExtraFields', () => {
    test('exports the exact 12 per-swipe extra fields', () => {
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
            'swipe_tool_calls',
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
});
