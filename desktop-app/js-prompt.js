// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { normalizeHttpOrigin } from './media-permission.js';

/**
 * Normalizes a `window.prompt(message, defaultValue)` IPC payload into strings.
 * @param {{ message?: unknown, defaultValue?: unknown } | null | undefined} payload
 * @returns {{ message: string, defaultValue: string }}
 */
export function normalizeJsPromptPayload(payload) {
    return {
        message: typeof payload?.message === 'string'
            ? payload.message
            : String(payload?.message ?? ''),
        defaultValue: typeof payload?.defaultValue === 'string'
            ? payload.defaultValue
            : String(payload?.defaultValue ?? ''),
    };
}

/**
 * Formats an origin attribution label when a prompt originates outside the
 * active app origin. Same-origin frames and local `srcdoc` / `about:blank` /
 * sandboxed frames (`'null'` origin) return an empty string.
 * @param {string | null | undefined} frameOrigin
 * @param {string | null | undefined} activeAppOrigin
 * @param {string} [template='%s']
 * @returns {string}
 */
export function resolveJsPromptOriginText(frameOrigin, activeAppOrigin, template = '%s') {
    const raw = typeof frameOrigin === 'string' ? frameOrigin.trim() : '';
    if (!raw || raw === 'null' || raw.startsWith('file:')) {
        return '';
    }
    const normalizedFrame = normalizeHttpOrigin(raw);
    const normalizedApp = normalizeHttpOrigin(activeAppOrigin);
    if (normalizedFrame && normalizedApp && normalizedFrame === normalizedApp) {
        return '';
    }
    const displayOrigin = normalizedFrame || raw;
    return String(template || '%s').replace('%s', displayOrigin);
}

/**
 * Serializes synchronous `window.prompt()` requests into one modal dialog at a
 * time in FIFO order. Every `reply` callback is guaranteed to run exactly once
 * with either a string or `null` so blocked `sendSync` callers never hang.
 *
 * @param {{
 *   prompt: (request: {
 *     message: string,
 *     defaultValue: string,
 *     frameOrigin: string,
 *     parent: any,
 *     sender: any,
 *   }, registerAbort: (abortFn: () => void) => void) => Promise<string | null>,
 *   log?: Pick<Console, 'error'>,
 * }} options
 */
export function createJsPromptController({ prompt, log = console }) {
    const queue = [];
    let dialogOpen = false;
    let shuttingDown = false;
    let abortActive = null;

    function wrapReply(reply) {
        let called = false;
        return (value) => {
            if (called) {
                return;
            }
            called = true;
            reply(value === null || value === undefined ? null : String(value));
        };
    }

    function handle(request, reply) {
        const replyOnce = wrapReply(reply);
        if (shuttingDown || request?.sender?.isDestroyed?.()) {
            replyOnce(null);
            return;
        }
        const { message, defaultValue } = normalizeJsPromptPayload(request);
        queue.push({
            message,
            defaultValue,
            frameOrigin: typeof request?.frameOrigin === 'string' ? request.frameOrigin : '',
            parent: request?.parent ?? null,
            sender: request?.sender ?? null,
            reply: replyOnce,
        });
        void showNext();
    }

    async function showNext() {
        if (dialogOpen || queue.length === 0) {
            return;
        }
        const pending = queue.shift();
        if (shuttingDown || pending.sender?.isDestroyed?.()) {
            pending.reply(null);
            void showNext();
            return;
        }
        dialogOpen = true;
        abortActive = null;
        let result = null;
        try {
            result = await prompt(
                {
                    message: pending.message,
                    defaultValue: pending.defaultValue,
                    frameOrigin: pending.frameOrigin,
                    parent: pending.parent,
                    sender: pending.sender,
                },
                (abortFn) => {
                    abortActive = typeof abortFn === 'function' ? abortFn : null;
                    if (shuttingDown && abortActive) {
                        const fn = abortActive;
                        abortActive = null;
                        fn();
                    }
                },
            );
        } catch (error) {
            log.error('[LukerJsPrompt] prompt dialog failed', error);
            result = null;
        }
        abortActive = null;
        dialogOpen = false;
        pending.reply(shuttingDown || result === null || result === undefined ? null : String(result));
        void showNext();
    }

    function cancelAll() {
        shuttingDown = true;
        while (queue.length > 0) {
            queue.shift().reply(null);
        }
        if (abortActive) {
            const fn = abortActive;
            abortActive = null;
            fn();
        }
    }

    return { handle, cancelAll };
}
