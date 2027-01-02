// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stateless cross-platform system notification helper for the Luker platform
// layer. Dispatches independently of main-chat generation notification state.

// downstream-limit(ui-layout): OS notification banners clip long body text; match the 180-char platform preview budget.
const NOTIFICATION_PREVIEW_CHARS = 180;
const NATIVE_BACKGROUND_CLASSES = ['luker-android-background', 'luker-ios-background'];

export const NATIVE_BACKGROUND_EVENT = 'luker:backgroundchange';

/**
 * Returns whether a native mobile shell has explicitly marked the document as backgrounded.
 * @param {Document | any} [doc]
 * @returns {boolean}
 */
export function hasNativeBackgroundMarker(doc = globalThis.document) {
    const classList = doc?.documentElement?.classList;
    if (!classList || typeof classList.contains !== 'function') {
        return false;
    }
    return NATIVE_BACKGROUND_CLASSES.some(cls => classList.contains(cls));
}

/**
 * Returns whether the page is currently visible and focused.
 * @param {Document | any} [doc]
 * @returns {boolean}
 */
export function isPageForeground(doc = globalThis.document) {
    if (!doc || doc.visibilityState !== 'visible') {
        return false;
    }
    if (hasNativeBackgroundMarker(doc)) {
        return false;
    }
    if (typeof doc.hasFocus === 'function') {
        return Boolean(doc.hasFocus());
    }
    return true;
}

/**
 * Reads global User Settings notification preferences from a Luker context.
 * @param {object | null} [ctx]
 * @returns {{ enabled: boolean, detailMode: 'status' | 'content' }}
 */
export function readGlobalNotificationSettings(ctx = null) {
    const pu = ctx?.powerUserSettings;
    const enabled = Boolean(pu?.message_complete_notification);
    const detailMode = pu?.message_complete_notification_detail_mode === 'status' ? 'status' : 'content';
    return { enabled, detailMode };
}

/**
 * Formats a system notification body respecting the user's detail mode privacy setting.
 * @param {{ statusText: string, previewText?: string, detailMode?: 'status' | 'content', maxChars?: number }} options
 * @returns {string}
 */
export function formatNotificationBody({
    statusText,
    previewText = '',
    detailMode = 'content',
    maxChars = NOTIFICATION_PREVIEW_CHARS,
} = {}) {
    const fallback = String(statusText || '').trim();
    if (detailMode === 'status') {
        return fallback;
    }
    const normalized = String(previewText || '').replace(/\s+/g, ' ').trim();
    if (!normalized) {
        return fallback;
    }
    const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 3
        ? Math.floor(Number(maxChars))
        : NOTIFICATION_PREVIEW_CHARS;
    return normalized.length > limit ? `${normalized.slice(0, limit - 3)}...` : normalized;
}

/**
 * Sends a system notification via the current runtime's native bridge or Browser Notification API.
 * Never prompts for permission; returns `{ sent: false, channel: 'none' }` when unavailable or ungranted.
 *
 * @param {{ title: string, body: string, tag?: string, onClick?: (() => void) | null, win?: Window | any }} options
 * @returns {{ sent: boolean, channel: 'ios' | 'android' | 'harmony' | 'browser' | 'none' | 'error', notification?: Notification }}
 */
export function sendSystemNotification({
    title,
    body,
    tag = '',
    onClick = null,
    win = globalThis.window,
} = {}) {
    if (!win || typeof win !== 'object') {
        return { sent: false, channel: 'none' };
    }

    const safeTitle = String(title || '').trim();
    const safeBody = String(body || '').trim();

    if (
        typeof win.LukerIOS === 'object'
        && win.LukerIOS !== null
        && typeof win.LukerIOS.notifyMessageFinished === 'function'
    ) {
        try {
            win.LukerIOS.notifyMessageFinished(safeTitle, safeBody);
            return { sent: true, channel: 'ios' };
        } catch (err) {
            console.error('[system-notification] Failed to send iOS notification:', err);
            return { sent: false, channel: 'error' };
        }
    }

    if (
        typeof win.LukerAndroid === 'object'
        && win.LukerAndroid !== null
        && typeof win.LukerAndroid.notifyMessageFinished === 'function'
    ) {
        try {
            win.LukerAndroid.notifyMessageFinished(safeTitle, safeBody);
            return { sent: true, channel: 'android' };
        } catch (err) {
            console.error('[system-notification] Failed to send Android notification:', err);
            return { sent: false, channel: 'error' };
        }
    }

    if (typeof win.LukerHarmony === 'object' && win.LukerHarmony !== null) {
        if (typeof win.LukerHarmony.notifyMessageFinished === 'function') {
            try {
                win.LukerHarmony.notifyMessageFinished(safeTitle, safeBody);
                return { sent: true, channel: 'harmony' };
            } catch (err) {
                console.error('[system-notification] Failed to send HarmonyOS notification:', err);
                return { sent: false, channel: 'error' };
            }
        }
        return { sent: false, channel: 'none' };
    }

    if (
        typeof win.Notification === 'function'
        && win.isSecureContext !== false
        && win.Notification.permission === 'granted'
    ) {
        try {
            const opts = {
                body: safeBody,
                renotify: true,
                ...(tag ? { tag: String(tag) } : {}),
            };
            const notification = new win.Notification(safeTitle, opts);
            notification.onclick = () => {
                try {
                    onClick?.();
                } catch (clickErr) {
                    console.error('[system-notification] Notification click handler failed:', clickErr);
                }
                try {
                    win.focus?.();
                } catch (focusErr) {
                    console.error('[system-notification] Failed to focus window on notification click:', focusErr);
                }
                try {
                    notification.close?.();
                } catch {
                    // Ignore close failures on already-dismissed notifications.
                }
            };
            return { sent: true, channel: 'browser', notification };
        } catch (err) {
            console.error('[system-notification] Failed to send browser notification:', err);
            return { sent: false, channel: 'error' };
        }
    }

    return { sent: false, channel: 'none' };
}
