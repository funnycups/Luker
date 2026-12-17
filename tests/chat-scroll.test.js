import {
    computeChatAutoScrollTarget,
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
        test('always locks in waifuMode', () => {
            expect(resolveChatScrollLock({
                waifuMode: true,
                scrollToMessageTop: false,
                currentScrollLock: false,
                scrollTop: 1000,
                scrollHeight: 1800,
                clientHeight: 800,
            })).toEqual({ scrollLock: true, clearLastAutoScrollTop: true });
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
});
