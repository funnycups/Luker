import {
    computeChatAutoScrollTarget,
    isChatScrollAtBottom,
    resolveChatResizeScroll,
    resolveChatScrollLock,
    shouldAutoScrollToNewMessageTop,
} from '../public/scripts/chat-scroll.js';

describe('chat-scroll helpers', () => {
    describe('shouldAutoScrollToNewMessageTop', () => {
        test('is false by default and true when either setting or waifuMode is enabled', () => {
            expect(shouldAutoScrollToNewMessageTop({})).toBe(false);
            expect(shouldAutoScrollToNewMessageTop({ auto_scroll_to_new_message_top: false, waifuMode: false })).toBe(false);
            expect(shouldAutoScrollToNewMessageTop({ auto_scroll_to_new_message_top: true, waifuMode: false })).toBe(true);
            expect(shouldAutoScrollToNewMessageTop({ auto_scroll_to_new_message_top: false, waifuMode: true })).toBe(true);
            expect(shouldAutoScrollToNewMessageTop({
                auto_scroll_chat_to_bottom: false,
                auto_scroll_to_new_message_top: true,
                waifuMode: false,
            })).toBe(false);
            expect(shouldAutoScrollToNewMessageTop({
                auto_scroll_chat_to_bottom: false,
                auto_scroll_to_new_message_top: true,
                waifuMode: true,
            })).toBe(true);
        });
    });

    describe('computeChatAutoScrollTarget', () => {
        test('scrolls to bottom when scrollToMessageTop is disabled', () => {
            expect(computeChatAutoScrollTarget({
                scrollHeight: 3000,
                clientHeight: 800,
                lastMessageTop: 1500,
                scrollToMessageTop: false,
            })).toBe(2200);

            expect(computeChatAutoScrollTarget({
                scrollHeight: 400,
                clientHeight: 800,
                lastMessageTop: 120,
                scrollToMessageTop: false,
            })).toBe(0);
        });

        test('aligns to the last message top when the message exceeds one viewport', () => {
            expect(computeChatAutoScrollTarget({
                scrollHeight: 5000,
                clientHeight: 800,
                lastMessageTop: 3200,
                scrollToMessageTop: true,
            })).toBe(3200);
        });

        test('clamps to maxScrollTop while a short new message is still shorter than one viewport', () => {
            expect(computeChatAutoScrollTarget({
                scrollHeight: 3600,
                clientHeight: 800,
                lastMessageTop: 3200,
                scrollToMessageTop: true,
            })).toBe(2800);
        });

        test('falls back to maxScrollTop when lastMessageTop is unavailable', () => {
            expect(computeChatAutoScrollTarget({
                scrollHeight: 3000,
                clientHeight: 800,
                lastMessageTop: null,
                scrollToMessageTop: true,
            })).toBe(2200);
        });
    });

    describe('resolveChatScrollLock', () => {
        test('always locks in waifuMode on manual scroll while ignoring our own programmatic auto-scroll echo', () => {
            expect(resolveChatScrollLock({
                waifuMode: true,
                scrollToMessageTop: false,
                currentScrollLock: false,
                scrollTop: 1000,
                scrollHeight: 1800,
                clientHeight: 800,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });

            expect(resolveChatScrollLock({
                waifuMode: true,
                scrollToMessageTop: false,
                currentScrollLock: false,
                scrollTop: 1000,
                scrollHeight: 2200,
                clientHeight: 800,
                lastAutoScrollTop: 1000,
            })).toEqual({ scrollLock: false, clearLastAutoScrollTop: false });
        });

        test('default bottom mode locks on scroll up and unlocks when returning to bottom', () => {
            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: false,
                currentScrollLock: false,
                scrollTop: 1500,
                scrollHeight: 3000,
                clientHeight: 800,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });

            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: false,
                currentScrollLock: true,
                scrollTop: 2198,
                scrollHeight: 3000,
                clientHeight: 800,
            })).toEqual({ scrollLock: false, clearLastAutoScrollTop: false });
        });

        test('message-top mode does not falsely lock on async scroll events from our own write during streaming growth', () => {
            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: false,
                scrollTop: 2800,
                scrollHeight: 3750,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: 2800,
            })).toEqual({ scrollLock: false, clearLastAutoScrollTop: false });
        });

        test('message-top mode stays unlocked when container shrinks and clamps scrollTop to the new target', () => {
            // Reasoning block collapsed: maxScrollTop shrank from 4000 to 2700,
            // browser clamped scrollTop to 2700, which equals min(lastMessageTop=3200, maxScrollTop=2700).
            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: false,
                scrollTop: 2700,
                scrollHeight: 3500,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: 3200,
            })).toEqual({ scrollLock: false, clearLastAutoScrollTop: false });
        });

        test('message-top mode locks when user scrolls down past message top or up into history', () => {
            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: false,
                scrollTop: 3600,
                scrollHeight: 5000,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: 3200,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });

            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: false,
                scrollTop: 2900,
                scrollHeight: 5000,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: 3200,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });
        });

        test('message-top mode stays locked even if the user later reaches bottom or scrolls past message top', () => {
            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: true,
                scrollTop: 4200,
                scrollHeight: 5000,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: null,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });

            expect(resolveChatScrollLock({
                waifuMode: false,
                scrollToMessageTop: true,
                currentScrollLock: true,
                scrollTop: 3200,
                scrollHeight: 5000,
                clientHeight: 800,
                lastMessageTop: 3200,
                lastAutoScrollTop: null,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });
        });
    });

    describe('isChatScrollAtBottom', () => {
        test('accepts subpixel and HiDPI fractional offsets within tolerance and rejects scrolled-up offsets', () => {
            expect(isChatScrollAtBottom({ scrollHeight: 11110, clientHeight: 741, scrollTop: 10369.52 })).toBe(true);
            expect(isChatScrollAtBottom({ scrollHeight: 11110, clientHeight: 741, scrollTop: 10364 })).toBe(true);
            expect(isChatScrollAtBottom({ scrollHeight: 11110, clientHeight: 741, scrollTop: 10360 })).toBe(false);
            expect(isChatScrollAtBottom({ scrollHeight: 400, clientHeight: 741, scrollTop: 0 })).toBe(true);
        });
    });

    describe('resolveChatResizeScroll', () => {
        test('keeps bottom-pinned reader at bottom across IME shrink and never subtracts delta on grow', () => {
            // IME opens: 741 -> 377 while pinned at bottom (even with fractional scrollTop).
            const onShrink = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: true,
                scrollHeight: 11110,
                clientHeight: 377,
                scrollTop: 10369.52,
            });
            expect(onShrink).toEqual({
                shouldScroll: true,
                targetScrollTop: 10733,
                nextClientHeight: 377,
                nextWasAtBottom: true,
                nextWasHidden: false,
                nextScrollTop: 10733,
            });

            // IME closes: 377 -> 741 after browser already clamped scrollTop back to bottom.
            const onGrow = resolveChatResizeScroll({
                lastClientHeight: 377,
                wasAtBottom: onShrink.nextWasAtBottom,
                scrollHeight: 11110,
                clientHeight: 741,
                scrollTop: 10369.52,
            });
            expect(onGrow).toEqual({
                shouldScroll: false,
                targetScrollTop: 10369.52,
                nextClientHeight: 741,
                nextWasAtBottom: true,
                nextWasHidden: false,
                nextScrollTop: 10369.52,
            });
        });

        test('leaves scrolled-up reader untouched across IME shrink/grow and toolbar height wobbles', () => {
            const onShrink = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: false,
                scrollHeight: 11110,
                clientHeight: 377,
                scrollTop: 9500,
            });
            expect(onShrink).toEqual({
                shouldScroll: false,
                targetScrollTop: 9500,
                nextClientHeight: 377,
                nextWasAtBottom: false,
                nextWasHidden: false,
                nextScrollTop: 9500,
            });

            const onGrow = resolveChatResizeScroll({
                lastClientHeight: 377,
                wasAtBottom: false,
                scrollHeight: 11110,
                clientHeight: 741,
                scrollTop: 9500,
            });
            expect(onGrow).toEqual({
                shouldScroll: false,
                targetScrollTop: 9500,
                nextClientHeight: 741,
                nextWasAtBottom: false,
                nextWasHidden: false,
                nextScrollTop: 9500,
            });
        });

        test('ignores transient 0px hide and restores bottom pinning without subtracting viewport height', () => {
            const onHide = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: true,
                lastScrollTop: 10369,
                scrollHeight: 0,
                clientHeight: 0,
                scrollTop: 0,
            });
            expect(onHide).toEqual({
                shouldScroll: false,
                targetScrollTop: 0,
                nextClientHeight: 741,
                nextWasAtBottom: true,
                nextWasHidden: true,
                nextScrollTop: 10369,
            });

            const onRestore = resolveChatResizeScroll({
                lastClientHeight: onHide.nextClientHeight,
                wasAtBottom: onHide.nextWasAtBottom,
                wasHidden: onHide.nextWasHidden,
                lastScrollTop: onHide.nextScrollTop,
                scrollHeight: 11110,
                clientHeight: 741,
                scrollTop: 0,
            });
            expect(onRestore).toEqual({
                shouldScroll: true,
                targetScrollTop: 10369,
                nextClientHeight: 741,
                nextWasAtBottom: true,
                nextWasHidden: false,
                nextScrollTop: 10369,
            });
        });

        test('restores non-bottom reading position when transient 0px hide resets scrollTop to 0', () => {
            const onHide = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: false,
                lastScrollTop: 9500,
                scrollHeight: 0,
                clientHeight: 0,
                scrollTop: 0,
            });
            expect(onHide).toEqual({
                shouldScroll: false,
                targetScrollTop: 0,
                nextClientHeight: 741,
                nextWasAtBottom: false,
                nextWasHidden: true,
                nextScrollTop: 9500,
            });

            const onRestore = resolveChatResizeScroll({
                lastClientHeight: onHide.nextClientHeight,
                wasAtBottom: onHide.nextWasAtBottom,
                wasHidden: onHide.nextWasHidden,
                lastScrollTop: onHide.nextScrollTop,
                scrollHeight: 11110,
                clientHeight: 741,
                scrollTop: 0,
            });
            expect(onRestore).toEqual({
                shouldScroll: true,
                targetScrollTop: 9500,
                nextClientHeight: 741,
                nextWasAtBottom: false,
                nextWasHidden: false,
                nextScrollTop: 9500,
            });
        });

        test('keeps browser-preserved non-bottom scrollTop across transient 0px hide without overwriting it', () => {
            const onRestore = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: false,
                wasHidden: true,
                lastScrollTop: 9500,
                scrollHeight: 11110,
                clientHeight: 741,
                scrollTop: 9500,
            });
            expect(onRestore).toEqual({
                shouldScroll: false,
                targetScrollTop: 9500,
                nextClientHeight: 741,
                nextWasAtBottom: false,
                nextWasHidden: false,
                nextScrollTop: 9500,
            });
        });

        test('does not pull an auto-scroll-disabled chat at scrollTop=0 down to bottom on shrink', () => {
            const onShrink = resolveChatResizeScroll({
                lastClientHeight: 741,
                wasAtBottom: true,
                scrollHeight: 12000,
                clientHeight: 377,
                scrollTop: 0,
            });
            expect(onShrink).toEqual({
                shouldScroll: false,
                targetScrollTop: 0,
                nextClientHeight: 377,
                nextWasAtBottom: false,
                nextWasHidden: false,
                nextScrollTop: 0,
            });
        });
    });
});
