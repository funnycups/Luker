// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, jest, afterEach } from '@jest/globals';
import {
    isPageForeground,
    readGlobalNotificationSettings,
    formatNotificationBody,
    sendSystemNotification,
} from '../../public/scripts/lib/system-notification.js';

describe('system-notification platform helper', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('isPageForeground', () => {
        test('returns true only when document is visible, focused, and not marked backgrounded by native shell', () => {
            expect(isPageForeground({ visibilityState: 'visible', hasFocus: () => true })).toBe(true);
            expect(isPageForeground({ visibilityState: 'hidden', hasFocus: () => true })).toBe(false);
            expect(isPageForeground({ visibilityState: 'visible', hasFocus: () => false })).toBe(false);
            expect(isPageForeground({ visibilityState: 'visible' })).toBe(true);
            expect(isPageForeground({
                visibilityState: 'visible',
                hasFocus: () => true,
                documentElement: {
                    classList: {
                        contains: (cls) => cls === 'luker-android-background',
                    },
                },
            })).toBe(false);
            expect(isPageForeground({
                visibilityState: 'visible',
                hasFocus: () => true,
                documentElement: {
                    classList: {
                        contains: (cls) => cls === 'luker-ios-background',
                    },
                },
            })).toBe(false);
            expect(isPageForeground(null)).toBe(false);
        });
    });

    describe('readGlobalNotificationSettings', () => {
        test('reads enabled flag and normalizes detailMode from powerUserSettings', () => {
            expect(readGlobalNotificationSettings(null)).toEqual({ enabled: false, detailMode: 'content' });
            expect(readGlobalNotificationSettings({
                powerUserSettings: {
                    message_complete_notification: true,
                    message_complete_notification_detail_mode: 'status',
                },
            })).toEqual({ enabled: true, detailMode: 'status' });
            expect(readGlobalNotificationSettings({
                powerUserSettings: {
                    message_complete_notification: true,
                    message_complete_notification_detail_mode: 'unknown',
                },
            })).toEqual({ enabled: true, detailMode: 'content' });
        });
    });

    describe('formatNotificationBody', () => {
        test('returns statusText when detailMode is status or previewText is blank', () => {
            expect(formatNotificationBody({
                statusText: 'AI Assistant reply is ready',
                previewText: 'Secret response details',
                detailMode: 'status',
            })).toBe('AI Assistant reply is ready');

            expect(formatNotificationBody({
                statusText: 'AI Assistant reply is ready',
                previewText: '   \n\t  ',
                detailMode: 'content',
            })).toBe('AI Assistant reply is ready');
        });

        test('normalizes whitespace and truncates long previews to OS banner budget', () => {
            expect(formatNotificationBody({
                statusText: 'Fallback',
                previewText: 'Hello   \n  world',
                detailMode: 'content',
            })).toBe('Hello world');

            const longText = 'A'.repeat(220);
            const formatted = formatNotificationBody({
                statusText: 'Fallback',
                previewText: longText,
                detailMode: 'content',
            });
            expect(formatted.length).toBe(180);
            expect(formatted.endsWith('...')).toBe(true);
        });
    });

    describe('sendSystemNotification', () => {
        test('dispatches to LukerIOS bridge first when available', () => {
            const iosNotify = jest.fn();
            const androidNotify = jest.fn();
            const BrowserNotification = jest.fn();
            BrowserNotification.permission = 'granted';

            const res = sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: {
                    LukerIOS: { notifyMessageFinished: iosNotify },
                    LukerAndroid: { notifyMessageFinished: androidNotify },
                    Notification: BrowserNotification,
                    isSecureContext: true,
                },
            });

            expect(res).toEqual({ sent: true, channel: 'ios' });
            expect(iosNotify).toHaveBeenCalledWith('AI Assistant', 'Done');
            expect(androidNotify).not.toHaveBeenCalled();
            expect(BrowserNotification).not.toHaveBeenCalled();
        });

        test('dispatches to LukerAndroid bridge when iOS bridge is absent', () => {
            const androidNotify = jest.fn();
            const BrowserNotification = jest.fn();
            BrowserNotification.permission = 'granted';

            const res = sendSystemNotification({
                title: 'Image Studio',
                body: 'Generated 1 image',
                win: {
                    LukerAndroid: { notifyMessageFinished: androidNotify },
                    Notification: BrowserNotification,
                    isSecureContext: true,
                },
            });

            expect(res).toEqual({ sent: true, channel: 'android' });
            expect(androidNotify).toHaveBeenCalledWith('Image Studio', 'Generated 1 image');
            expect(BrowserNotification).not.toHaveBeenCalled();
        });

        test('dispatches to LukerHarmony bridge when notifyMessageFinished is available and falls back to none without invoking Notification otherwise', () => {
            const harmonyNotify = jest.fn();
            const BrowserNotification = jest.fn();
            BrowserNotification.permission = 'granted';

            const supportedRes = sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: {
                    LukerHarmony: { notifyMessageFinished: harmonyNotify },
                    Notification: BrowserNotification,
                    isSecureContext: true,
                },
            });

            expect(supportedRes).toEqual({ sent: true, channel: 'harmony' });
            expect(harmonyNotify).toHaveBeenCalledWith('AI Assistant', 'Done');
            expect(BrowserNotification).not.toHaveBeenCalled();

            const legacyRes = sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: {
                    LukerHarmony: {},
                    Notification: BrowserNotification,
                    isSecureContext: true,
                },
            });

            expect(legacyRes).toEqual({ sent: false, channel: 'none' });
            expect(BrowserNotification).not.toHaveBeenCalled();
        });

        test('dispatches browser Notification only when granted and wires onclick to focus + callback without requesting permission', () => {
            const created = [];
            const requestPermission = jest.fn();
            function MockNotification(title, opts) {
                this.title = title;
                this.opts = opts;
                this.onclick = null;
                this.close = jest.fn();
                created.push(this);
            }
            MockNotification.permission = 'granted';
            MockNotification.requestPermission = requestPermission;

            const order = [];
            const winFocus = jest.fn(() => order.push('focus'));
            const onClick = jest.fn(() => order.push('onClick'));

            const res = sendSystemNotification({
                title: 'AI Assistant',
                body: 'Reply ready',
                tag: 'luker-wb-ask-1',
                onClick,
                win: {
                    Notification: MockNotification,
                    isSecureContext: true,
                    focus: winFocus,
                },
            });

            expect(res.sent).toBe(true);
            expect(res.channel).toBe('browser');
            expect(created).toHaveLength(1);
            expect(created[0].title).toBe('AI Assistant');
            expect(created[0].opts).toEqual({
                body: 'Reply ready',
                tag: 'luker-wb-ask-1',
                renotify: true,
            });
            expect(requestPermission).not.toHaveBeenCalled();

            created[0].onclick();
            expect(winFocus).toHaveBeenCalledTimes(1);
            expect(onClick).toHaveBeenCalledTimes(1);
            expect(order).toEqual(['onClick', 'focus']);
            expect(created[0].close).toHaveBeenCalledTimes(1);
        });

        test('does not send or request permission when browser permission is default or denied or insecure context', () => {
            const requestPermission = jest.fn();
            const MockNotification = jest.fn();
            MockNotification.requestPermission = requestPermission;

            MockNotification.permission = 'default';
            expect(sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: { Notification: MockNotification, isSecureContext: true },
            })).toEqual({ sent: false, channel: 'none' });

            MockNotification.permission = 'denied';
            expect(sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: { Notification: MockNotification, isSecureContext: true },
            })).toEqual({ sent: false, channel: 'none' });

            MockNotification.permission = 'granted';
            expect(sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: { Notification: MockNotification, isSecureContext: false },
            })).toEqual({ sent: false, channel: 'none' });

            expect(MockNotification).not.toHaveBeenCalled();
            expect(requestPermission).not.toHaveBeenCalled();
        });

        test('logs error and returns error channel when underlying notification bridge throws', () => {
            const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            const res = sendSystemNotification({
                title: 'AI Assistant',
                body: 'Done',
                win: {
                    LukerIOS: {
                        notifyMessageFinished: () => {
                            throw new Error('bridge unavailable');
                        },
                    },
                },
            });

            expect(res).toEqual({ sent: false, channel: 'error' });
            expect(errSpy).toHaveBeenCalled();
        });
    });
});
