// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { MEDIA_DISPLAY, MEDIA_TYPE } from '../../public/scripts/constants.js';
import {
    INITIAL_RENDER_WINDOW,
    PROGRESSIVE_FRAME_BUDGET_MS,
    planProgressiveChatRender,
    resolvePrependScrollTop,
    resolveShowMoreWithPendingRender,
    stepProgressiveBatch,
} from '../../public/scripts/lib/chat-render-scheduler.js';
import { wrapQuotedText } from '../../public/scripts/lib/message-quote-wrap.js';
import { encodeStyleTags } from '../../public/scripts/lib/style-tag-encoding.js';
import {
    ensureMessageMediaIsArray,
} from '../../public/scripts/messages/media-pipeline.js';
import {
    createMessageRenderer,
    formatCharacterAvatar,
} from '../../public/scripts/messages/renderer.js';
import {
    resetAllRuntimeStores,
    setCharacters,
} from '../../public/scripts/state/index.js';

beforeEach(() => {
    resetAllRuntimeStores();
});

afterEach(() => {
    resetAllRuntimeStores();
    jest.restoreAllMocks();
});

describe('message media pipeline pure helpers', () => {
    test('ensureMessageMediaIsArray migrates legacy file, image_swipes, image, and video properties and is idempotent', () => {
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});

        expect(() => ensureMessageMediaIsArray(null)).not.toThrow();
        expect(() => ensureMessageMediaIsArray({})).not.toThrow();

        const mes = {
            extra: {
                file: { name: 'notes.txt', size: 12 },
                image_swipes: ['/img/a.png', '/img/b.png'],
                image: '/img/b.png',
                video: '/vid/clip.mp4',
            },
        };

        ensureMessageMediaIsArray(mes);

        expect(mes.extra.files).toEqual([{ name: 'notes.txt', size: 12 }]);
        expect(mes.extra.media_display).toBe(MEDIA_DISPLAY.GALLERY);
        expect(mes.extra.media_index).toBe(1);
        expect(mes.extra.media).toEqual([
            { type: MEDIA_TYPE.IMAGE, url: '/img/a.png' },
            { type: MEDIA_TYPE.IMAGE, url: '/img/b.png' },
            { type: MEDIA_TYPE.VIDEO, url: '/vid/clip.mp4' },
        ]);

        // Legacy single properties become non-enumerable, non-configurable getter/setter wrappers.
        for (const prop of ['file', 'image', 'video']) {
            const desc = Object.getOwnPropertyDescriptor(mes.extra, prop);
            expect(desc.enumerable).toBe(false);
            expect(desc.configurable).toBe(false);
            expect(typeof desc.get).toBe('function');
            expect(typeof desc.set).toBe('function');
        }

        expect(mes.extra.file).toEqual({ name: 'notes.txt', size: 12 });
        expect(mes.extra.image).toBe('/img/a.png');
        expect(mes.extra.video).toBe('/vid/clip.mp4');
        mes.extra.image = '/img/ignored.png';
        expect(mes.extra.image).toBe('/img/a.png');
        expect(traceSpy).toHaveBeenCalled();

        // Calling a second time must be idempotent without throwing or duplicating items.
        ensureMessageMediaIsArray(mes);
        expect(mes.extra.files).toHaveLength(1);
        expect(mes.extra.media).toHaveLength(3);
        expect(mes.extra.media_index).toBe(1);
    });
});

describe('message renderer pure helpers', () => {
    function createMinimalRenderer() {
        return createMessageRenderer({
            default_avatar: 'img/ai4.png',
            moment: (ts) => ({
                _ms: Number(ts),
                diff(other, unit, asFloat) {
                    const delta = (this._ms - other._ms) / (unit === 'seconds' ? 1000 : 1);
                    return asFloat ? delta : Math.trunc(delta);
                },
                format() {
                    return `FMT(${this._ms})`;
                },
            }),
            t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), ''),
        });
    }

    test('formatCharacterAvatar and getCharacterAvatar resolve character avatars and fall back to defaultAvatar', () => {
        const renderer = createMinimalRenderer();
        setCharacters([
            { avatar: 'alice.png' },
            { avatar: 'none' },
            {},
        ]);

        expect(formatCharacterAvatar('alice.png')).toBe('characters/alice.png');
        expect(renderer.formatCharacterAvatar('bob.png')).toBe('characters/bob.png');
        expect(renderer.getCharacterAvatar(0)).toBe('characters/alice.png');
        expect(renderer.getCharacterAvatar(1)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(2)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(99)).toBe('img/ai4.png');
    });

    test('formatGenerationTimer formats valid durations with optional TTFT, reasoning, and token rate and handles missing or invalid values', () => {
        const renderer = createMinimalRenderer();

        expect(renderer.formatGenerationTimer(null, 2000, 10)).toEqual({});
        expect(renderer.formatGenerationTimer(1000, null, 10)).toEqual({});

        const full = renderer.formatGenerationTimer(1000, 3500, 50, 800, 250);
        expect(full.timerValue).toBe('2.5s');
        expect(full.timerTitle).toBe([
            'Generation queued: FMT(1000)',
            'Reply received: FMT(3500)',
            'Time to generate: 2.5 seconds',
            'Time to first token: 0.25 seconds',
            'Time to think: 0.8 seconds',
            'Token rate: 20.000 t/s',
        ].join('\n'));

        const minimal = renderer.formatGenerationTimer(1000, 2000, 0);
        expect(minimal.timerValue).toBe('1.0s');
        expect(minimal.timerTitle).not.toContain('Time to first token');
        expect(minimal.timerTitle).not.toContain('Time to think');
        expect(minimal.timerTitle).not.toContain('Token rate');

        const negative = renderer.formatGenerationTimer(5000, 2000, 10);
        expect(negative.timerValue).toBe('');
        expect(negative.timerTitle).toContain('Time to generate: -3 seconds');
    });
});

describe('progressive chat render scheduler pure helpers', () => {
    test('planProgressiveChatRender routes empty, short, custom-non-progressive, and long chats accurately', () => {
        expect(planProgressiveChatRender({ totalCount: 0, startIndex: 0 })).toEqual({
            mode: 'empty',
            initialStart: 0,
            initialEnd: 0,
            remainingStart: 0,
            remainingEnd: 0,
        });

        expect(planProgressiveChatRender({ totalCount: 10, startIndex: 10 })).toEqual({
            mode: 'empty',
            initialStart: 10,
            initialEnd: 10,
            remainingStart: 10,
            remainingEnd: 10,
        });

        // Short chats at or under the initial window render synchronously in one pass.
        expect(planProgressiveChatRender({ totalCount: INITIAL_RENDER_WINDOW, startIndex: 0 })).toEqual({
            mode: 'sync',
            initialStart: 0,
            initialEnd: INITIAL_RENDER_WINDOW,
            remainingStart: 0,
            remainingEnd: 0,
        });

        // Disabling progressive mode (e.g. non-active targetChat or no rAF) forces full sync.
        expect(planProgressiveChatRender({ totalCount: 100, startIndex: 0, canUseProgressive: false })).toEqual({
            mode: 'sync',
            initialStart: 0,
            initialEnd: 100,
            remainingStart: 0,
            remainingEnd: 0,
        });

        // Long chats render the latest window synchronously and schedule the older prefix.
        expect(planProgressiveChatRender({ totalCount: 100, startIndex: 20 })).toEqual({
            mode: 'progressive',
            initialStart: 100 - INITIAL_RENDER_WINDOW,
            initialEnd: 100,
            remainingStart: 20,
            remainingEnd: 100 - INITIAL_RENDER_WINDOW,
        });
    });

    test('stepProgressiveBatch prepends newest-to-oldest within frame budget, guarantees forward progress, and aborts on invalidation', () => {
        let clock = 0;
        const renderedOrder = [];
        const batch1 = stepProgressiveBatch({
            remainingStart: 10,
            cursorEnd: 20,
            frameBudgetMs: PROGRESSIVE_FRAME_BUDGET_MS,
            now: () => clock,
            renderMessage: (index) => {
                renderedOrder.push(index);
                clock += 4;
                return `mes-${index}`;
            },
        });

        // 3 items consume 12ms (>= 10ms budget), built newest-to-oldest (19,18,17) and returned ascending.
        expect(renderedOrder).toEqual([19, 18, 17]);
        expect(batch1).toEqual({
            aborted: false,
            batchStart: 17,
            batchEnd: 20,
            items: ['mes-17', 'mes-18', 'mes-19'],
            nextCursorEnd: 17,
            done: false,
        });

        // Single slow message exceeding the entire budget still makes 1-message progress.
        const slowBatch = stepProgressiveBatch({
            remainingStart: 10,
            cursorEnd: 17,
            frameBudgetMs: 10,
            now: () => clock,
            renderMessage: (index) => {
                clock += 50;
                return `mes-${index}`;
            },
        });
        expect(slowBatch).toEqual({
            aborted: false,
            batchStart: 16,
            batchEnd: 17,
            items: ['mes-16'],
            nextCursorEnd: 16,
            done: false,
        });

        // Remaining fast items complete and mark done=true.
        const finalBatch = stepProgressiveBatch({
            remainingStart: 14,
            cursorEnd: 16,
            frameBudgetMs: 10,
            now: () => clock,
            renderMessage: (index) => {
                clock += 1;
                return `mes-${index}`;
            },
        });
        expect(finalBatch).toEqual({
            aborted: false,
            batchStart: 14,
            batchEnd: 16,
            items: ['mes-14', 'mes-15'],
            nextCursorEnd: 14,
            done: true,
        });

        // Null return (e.g. concurrent chat switch/clear) aborts immediately without partial items.
        const abortedBatch = stepProgressiveBatch({
            remainingStart: 0,
            cursorEnd: 10,
            frameBudgetMs: 10,
            now: () => clock,
            renderMessage: (index) => (index === 8 ? null : `mes-${index}`),
        });
        expect(abortedBatch.aborted).toBe(true);
        expect(abortedBatch.items).toEqual([]);
        expect(abortedBatch.done).toBe(false);
    });

    test('resolvePrependScrollTop preserves bottom pinning or viewport reading offset idempotently', () => {
        // No height growth -> no adjustment.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 100,
            beforeScrollHeight: 800,
            afterScrollHeight: 800,
            clientHeight: 500,
            autoScrollToBottom: true,
            scrollLock: false,
        })).toEqual({
            shouldAdjust: false,
            scrollTop: 100,
            isAutoScroll: false,
        });

        // User near bottom with auto-scroll active -> stay pinned to new bottom.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 298,
            beforeScrollHeight: 800,
            afterScrollHeight: 2000,
            clientHeight: 500,
            autoScrollToBottom: true,
            scrollLock: false,
        })).toEqual({
            shouldAdjust: true,
            scrollTop: 1500,
            isAutoScroll: true,
        });

        // Short initial screen (< clientHeight) expanding past viewport while auto-scroll is active.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 0,
            beforeScrollHeight: 400,
            afterScrollHeight: 1100,
            clientHeight: 600,
            autoScrollToBottom: true,
            scrollLock: false,
        })).toEqual({
            shouldAdjust: true,
            scrollTop: 500,
            isAutoScroll: true,
        });

        // scrollToMessageTop aligns to the post-prepend last message top when following bottom.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 300,
            beforeScrollHeight: 800,
            afterScrollHeight: 2200,
            clientHeight: 500,
            autoScrollToBottom: true,
            scrollLock: false,
            scrollToMessageTop: true,
            afterLastMessageTop: 1420,
        })).toEqual({
            shouldAdjust: true,
            scrollTop: 1420,
            isAutoScroll: true,
        });

        // scrollToMessageTop keeps following when an oversized tail message parked beforeScrollTop above maxScrollTop.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 620,
            beforeScrollHeight: 2000,
            afterScrollHeight: 3400,
            clientHeight: 500,
            autoScrollToBottom: true,
            scrollLock: false,
            scrollToMessageTop: true,
            afterLastMessageTop: 2020,
        })).toEqual({
            shouldAdjust: true,
            scrollTop: 2020,
            isAutoScroll: true,
        });

        // User scrolled up (or scrollLock active) -> compensate relative to beforeScrollTop.
        expect(resolvePrependScrollTop({
            beforeScrollTop: 120,
            beforeScrollHeight: 800,
            afterScrollHeight: 1650,
            clientHeight: 500,
            autoScrollToBottom: true,
            scrollLock: true,
        })).toEqual({
            shouldAdjust: true,
            scrollTop: 970,
            isAutoScroll: false,
        });
    });

    test('resolveShowMoreWithPendingRender reconciles full takeover vs partial manual load', () => {
        // Loading more than or equal to pending target cancels progressive queue cleanly.
        expect(resolveShowMoreWithPendingRender({
            requestedCount: 100,
            firstDisplayedMesId: 184,
            pendingTargetStartIndex: 100,
        })).toEqual({
            firstId: 84,
            resumeRange: null,
        });

        // Loading Number.MAX_SAFE_INTEGER clamps cleanly to 0 with no resume range.
        expect(resolveShowMoreWithPendingRender({
            requestedCount: Number.MAX_SAFE_INTEGER,
            firstDisplayedMesId: 184,
            pendingTargetStartIndex: 100,
        })).toEqual({
            firstId: 0,
            resumeRange: null,
        });

        // Small explicit count that stops above pendingTargetStartIndex hands remaining prefix back.
        expect(resolveShowMoreWithPendingRender({
            requestedCount: 10,
            firstDisplayedMesId: 84,
            pendingTargetStartIndex: 0,
        })).toEqual({
            firstId: 74,
            resumeRange: { start: 0, end: 74 },
        });
    });
});

describe('wrapQuotedText pure helper', () => {
    test('wraps all six quote pairs on single lines while respecting nesting and line terminators', () => {
        expect(wrapQuotedText('')).toBe('');
        expect(wrapQuotedText('"')).toBe('"');
        expect(wrapQuotedText('""')).toBe('<q>""</q>');

        expect(wrapQuotedText(
            'He said "hello", “world”, «bonjour», 「こんにちは」, 『さようなら』, and ＂fullwidth＂.',
        )).toBe(
            'He said <q>"hello"</q>, <q>“world”</q>, <q>«bonjour»</q>, <q>「こんにちは」</q>, <q>『さようなら』</q>, and <q>＂fullwidth＂</q>.',
        );

        // Nested quotes inside a closed outer quote pair stay unwrapped; unclosed outer quote leaves inner pair wrappable.
        expect(wrapQuotedText('“He said "hi" to me”')).toBe('<q>“He said "hi" to me”</q>');
        expect(wrapQuotedText('“He said "hi" to me')).toBe('“He said <q>"hi"</q> to me');
        expect(wrapQuotedText('「甲「乙」丙」')).toBe('<q>「甲「乙」</q>丙」');

        // Quotes never span across ECMAScript line terminators (\n, \r, \u2028, \u2029).
        expect(wrapQuotedText('"line1\nline2"')).toBe('"line1\nline2"');
        expect(wrapQuotedText('"line1\rline2"')).toBe('"line1\rline2"');
        expect(wrapQuotedText('"line1\u2028line2"')).toBe('"line1\u2028line2"');
        expect(wrapQuotedText('"line1\u2029line2"')).toBe('"line1\u2029line2"');
        expect(wrapQuotedText('"unclosed\n"closed"')).toBe('"unclosed\n<q>"closed"</q>');
    });

    test('skips style tags (with or without attributes) and code fences/spans with matching fallback priority', () => {
        expect(wrapQuotedText('<style>body { font-family: "Inter"; }</style> "outside"'))
            .toBe('<style>body { font-family: "Inter"; }</style> <q>"outside"</q>');
        expect(wrapQuotedText('<style type="text/css">body { content: "x"; }</style> "outside"'))
            .toBe('<style type="text/css">body { content: "x"; }</style> <q>"outside"</q>');
        expect(wrapQuotedText('<STYLE\n media="screen">body { content: "x"; }</STYLE > "outside"'))
            .toBe('<STYLE\n media="screen">body { content: "x"; }</STYLE > <q>"outside"</q>');
        expect(wrapQuotedText('<style/type="text/css">body { content: "x"; }</style> "outside"'))
            .toBe('<style/type="text/css">body { content: "x"; }</style> <q>"outside"</q>');

        // Non-style tags starting with "style" and unclosed <style> tags do not suppress later quotes.
        expect(wrapQuotedText('<stylesheet>"inside"</stylesheet>')).toBe('<stylesheet><q>"inside"</q></stylesheet>');
        expect(wrapQuotedText('<style-custom>"inside"</style-custom>')).toBe('<style-custom><q>"inside"</q></style-custom>');
        expect(wrapQuotedText('<style>"unclosed"')).toBe('<style><q>"unclosed"</q>');

        // Code fences and inline code spans protect quotes inside them.
        expect(wrapQuotedText('```js\nconst s = "hello";\n``` "after"')).toBe('```js\nconst s = "hello";\n``` <q>"after"</q>');
        expect(wrapQuotedText('~~~\nconst s = "hello";\n~~~ "after"')).toBe('~~~\nconst s = "hello";\n~~~ <q>"after"</q>');
        expect(wrapQuotedText('``"hello"`` "after"')).toBe('``"hello"`` <q>"after"</q>');
        expect(wrapQuotedText('`"hello"` "after"')).toBe('`"hello"` <q>"after"</q>');

        // Unclosed triple backticks fall back to double/single backticks identically to left-to-right regex alternation.
        expect(wrapQuotedText('```"hi"')).toBe('```<q>"hi"</q>');
        expect(wrapQuotedText('```"hi"`')).toBe('```"hi"`');
        expect(wrapQuotedText('```"hi"``')).toBe('```"hi"``');
        expect(wrapQuotedText('`````"hi"')).toBe('`````<q>"hi"</q>');
        expect(wrapQuotedText('`````"hi"`')).toBe('`````"hi"`');
    });

    test('handles 200,000 spaces and adversarial unclosed delimiters without quadratic backtracking', () => {
        const spacesOnly = ' '.repeat(200_000);
        expect(wrapQuotedText(spacesOnly)).toBe(spacesOnly);

        const spacesWithQuote = ' '.repeat(200_000) + '"tail"';
        expect(wrapQuotedText(spacesWithQuote).endsWith('<q>"tail"</q>')).toBe(true);

        const unclosedQuotes = '\u201C'.repeat(50_000) + ' '.repeat(50_000);
        expect(wrapQuotedText(unclosedQuotes)).toBe(unclosedQuotes);

        const unclosedStyles = '<style type="text/css">'.repeat(20_000) + '"ok"';
        expect(wrapQuotedText(unclosedStyles).endsWith('<q>"ok"</q>')).toBe(true);
    });
});

describe('encodeStyleTags linear scanner', () => {
    test('encodes plain, attributed, and quoted->-containing <style> tags without premature truncation', () => {
        expect(encodeStyleTags('Before <style>.a { color: red; }</style> After'))
            .toBe(`Before <custom-style>${encodeURIComponent('.a { color: red; }')}</custom-style> After`);

        expect(encodeStyleTags('<style data-x="a > b">.a{}</style>'))
            .toBe(`<custom-style>${encodeURIComponent('.a{}')}</custom-style>`);

        expect(encodeStyleTags('<STYLE media=\'(width > 600px)\' data-title="it\'s > fine">\n.a > .b { content: "</ps>"; }\n</STYLE >'))
            .toBe(`<custom-style>${encodeURIComponent('\n.a > .b { content: "</ps>"; }\n')}</custom-style>`);

        expect(encodeStyleTags('<style/data-x="1>2">p{margin:0}</style> and <style>h1{}</style>'))
            .toBe(`<custom-style>${encodeURIComponent('p{margin:0}')}</custom-style> and <custom-style>${encodeURIComponent('h1{}')}</custom-style>`);

        // Non-style tags starting with "style" and unclosed <style> tags remain untouched.
        expect(encodeStyleTags('<stylesheet>.a{}</stylesheet>')).toBe('<stylesheet>.a{}</stylesheet>');
        expect(encodeStyleTags('<style-box data-x="a > b">.a{}</style-box>')).toBe('<style-box data-x="a > b">.a{}</style-box>');
        expect(encodeStyleTags('<style data-x="unclosed > .a{}</style>')).toBe('<style data-x="unclosed > .a{}</style>');
    });
});
