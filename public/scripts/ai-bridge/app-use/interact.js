// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live UI interaction driver for `wb_app_interact`.
 *
 * Executes `click`, `fill`, `select`, `set_checked`, and `scroll` with
 * visibility checks, smooth non-blocking visual cursor feedback, and a hard
 * guard protecting `[data-luker-ai-ignore-interact="true"]` regions.
 */

import {
    checkHitTestOccluded,
    getElementByRef,
    getElementRect,
    isElementVisible,
} from './snapshot.js';

const CURSOR_EL_ID = 'luker-ai-bridge-visual-cursor';
const SCROLL_STEP_PX = 360;

function ensureVisualCursor(doc) {
    if (!doc || !doc.body) return null;
    let cursor = doc.getElementById(CURSOR_EL_ID);
    if (!cursor) {
        cursor = doc.createElement('div');
        cursor.id = CURSOR_EL_ID;
        cursor.setAttribute('data-luker-ai-ignore-interact', 'true');
        cursor.setAttribute('aria-hidden', 'true');
        Object.assign(cursor.style, {
            position: 'fixed',
            top: '0px',
            left: '0px',
            width: '18px',
            height: '18px',
            borderRadius: '999px',
            border: '2px solid #ef4444',
            background: 'rgba(239, 68, 68, 0.22)',
            boxShadow: '0 0 0 3px rgba(239, 68, 68, 0.14)',
            pointerEvents: 'none',
            zIndex: '2147483647',
            opacity: '0',
            transform: 'translate(-9999px, -9999px)',
            transition: 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
        });
        doc.body.appendChild(cursor);
    }
    return cursor;
}

function showVisualCursorFeedback(el) {
    try {
        const doc = el?.ownerDocument;
        const cursor = ensureVisualCursor(doc);
        if (!cursor || typeof el.getBoundingClientRect !== 'function') return;
        const rect = el.getBoundingClientRect();
        const cx = Math.round(rect.left + rect.width / 2 - 9);
        const cy = Math.round(rect.top + rect.height / 2 - 9);
        cursor.style.opacity = '1';
        cursor.style.transform = `translate(${cx}px, ${cy}px)`;
    } catch {
        // Visual feedback is strictly non-blocking
    }
}

function resolveTargetElement({ ref = null, selector = null, root = null } = {}) {
    if (typeof document === 'undefined') {
        return { error: 'DOM is unavailable in this environment.', code: 'no_dom' };
    }

    if (ref) {
        const el = getElementByRef(ref);
        if (!el) {
            return {
                error: `Element ref "${ref}" is not found or has expired; take a fresh snapshot.`,
                code: 'ref_not_found',
            };
        }
        return { element: el };
    }

    if (selector) {
        let scope = document;
        if (root) {
            const rootEl = typeof root === 'string'
                ? (getElementByRef(root) || document.querySelector(root))
                : root;
            if (!rootEl) {
                return { error: `Root "${String(root)}" not found.`, code: 'root_not_found' };
            }
            if (rootEl.tagName === 'IFRAME') {
                try {
                    scope = rootEl.contentDocument || document;
                } catch {
                    return { error: `Root iframe "${String(root)}" is cross-origin.`, code: 'cross_origin' };
                }
            } else {
                scope = rootEl;
            }
        }
        const el = scope.querySelector?.(selector);
        if (!el) {
            return { error: `Selector "${selector}" matched no element.`, code: 'element_not_found' };
        }
        return { element: el };
    }

    return { error: 'Either `ref` or `selector` is required for app_interact.', code: 'invalid_args' };
}

function isIgnoredInteractTarget(el) {
    return Boolean(el?.closest?.('[data-luker-ai-ignore-interact="true"]'));
}

function observeControlState(el) {
    const tag = el.tagName;
    const state = {
        tag: tag.toLowerCase(),
        ...(el.id ? { id: el.id } : {}),
        disabled: Boolean(el.disabled),
    };
    if (tag === 'INPUT') {
        const type = String(el.getAttribute('type') || 'text').toLowerCase();
        state.inputType = type;
        if (type === 'checkbox' || type === 'radio') {
            state.checked = Boolean(el.checked);
        } else if (type === 'password') {
            state.masked = true;
        } else {
            state.value = String(el.value ?? '');
        }
    } else if (tag === 'TEXTAREA' || tag === 'SELECT') {
        state.value = String(el.value ?? '');
    } else {
        state.text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    }
    if (typeof el.scrollTop === 'number') {
        state.scrollTop = Math.round(el.scrollTop);
        state.scrollLeft = Math.round(el.scrollLeft || 0);
    }
    return state;
}

/**
 * Executes a live UI interaction against a target control resolved via
 * snapshot `ref` or CSS `selector`.
 *
 * @param {{
 *   action: 'click' | 'fill' | 'select' | 'set_checked' | 'scroll',
 *   ref?: string | null,
 *   selector?: string | null,
 *   root?: string | Element | null,
 *   value?: string,
 *   checked?: boolean,
 *   direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom',
 *   allowIgnored?: boolean,
 * }} params
 */
export async function interactWithApp({
    action,
    ref = null,
    selector = null,
    root = null,
    value = undefined,
    checked = undefined,
    direction = 'down',
    allowIgnored = undefined,
} = {}) {
    const normalizedAction = String(action || '').trim().toLowerCase();
    if (!['click', 'fill', 'select', 'set_checked', 'scroll'].includes(normalizedAction)) {
        return { ok: false, code: 'invalid_action', error: `Unsupported app_interact action "${action}".` };
    }

    const resolved = resolveTargetElement({ ref, selector, root });
    if (resolved.error) {
        return { ok: false, code: resolved.code, error: resolved.error };
    }
    const el = resolved.element;

    const bypassIgnore = allowIgnored === true;
    if (!bypassIgnore && isIgnoredInteractTarget(el)) {
        return {
            ok: false,
            code: 'interact_ignored',
            error: 'Target element is inside a protected [data-luker-ai-ignore-interact="true"] region.',
        };
    }

    if (!isElementVisible(el)) {
        return {
            ok: false,
            code: 'not_visible',
            error: 'Target control is hidden or inside a closed drawer/container and cannot be interacted with.',
        };
    }

    if (normalizedAction !== 'scroll' && checkHitTestOccluded(el, getElementRect(el))) {
        return {
            ok: false,
            code: 'occluded',
            error: 'Target control is occluded by another foreground element.',
        };
    }

    if (el.disabled && normalizedAction !== 'scroll') {
        return {
            ok: false,
            code: 'element_disabled',
            error: 'Target control is disabled and cannot be interacted with.',
        };
    }

    const win = el.ownerDocument?.defaultView || globalThis;
    const EventCtor = win.Event || Event;
    showVisualCursorFeedback(el);

    switch (normalizedAction) {
        case 'click': {
            if (typeof el.focus === 'function') el.focus();
            el.click();
            break;
        }

        case 'fill': {
            if (value === undefined || value === null) {
                return { ok: false, code: 'invalid_args', error: 'Action "fill" requires a string `value`.' };
            }
            const nextVal = String(value);
            if (typeof el.focus === 'function') el.focus();
            if ('value' in el) {
                el.value = nextVal;
            } else if (el.isContentEditable) {
                el.textContent = nextVal;
            } else {
                return { ok: false, code: 'not_editable', error: `Element <${el.tagName.toLowerCase()}> does not accept text input.` };
            }
            el.dispatchEvent(new EventCtor('input', { bubbles: true }));
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
            break;
        }

        case 'select': {
            if (el.tagName !== 'SELECT') {
                return { ok: false, code: 'not_select', error: `Action "select" requires a <select> element, got <${el.tagName.toLowerCase()}>.` };
            }
            const desired = String(value ?? '');
            const options = Array.from(el.options || []);
            const matched = options.find((opt) => opt.value === desired)
                || options.find((opt) => String(opt.textContent || '').trim() === desired);
            if (!matched) {
                return {
                    ok: false,
                    code: 'option_not_found',
                    error: `Option "${desired}" was not found in <select>.`,
                };
            }
            el.value = matched.value;
            el.dispatchEvent(new EventCtor('input', { bubbles: true }));
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
            break;
        }

        case 'set_checked': {
            if (el.tagName !== 'INPUT' || !['checkbox', 'radio'].includes(String(el.type || '').toLowerCase())) {
                return { ok: false, code: 'not_checkable', error: 'Action "set_checked" requires a checkbox or radio input.' };
            }
            const desired = Boolean(checked);
            if (el.checked !== desired) {
                el.checked = desired;
                el.dispatchEvent(new EventCtor('input', { bubbles: true }));
                el.dispatchEvent(new EventCtor('change', { bubbles: true }));
            }
            break;
        }

        case 'scroll': {
            const dir = String(direction || 'down').trim().toLowerCase();
            if (dir === 'top') {
                el.scrollTop = 0;
            } else if (dir === 'bottom') {
                el.scrollTop = el.scrollHeight || 0;
            } else {
                const delta = {
                    down: { top: SCROLL_STEP_PX, left: 0 },
                    up: { top: -SCROLL_STEP_PX, left: 0 },
                    right: { top: 0, left: SCROLL_STEP_PX },
                    left: { top: 0, left: -SCROLL_STEP_PX },
                }[dir];
                if (!delta) {
                    return { ok: false, code: 'invalid_args', error: `Unsupported scroll direction "${direction}".` };
                }
                if (typeof el.scrollBy === 'function') {
                    el.scrollBy(delta);
                } else {
                    el.scrollTop = (el.scrollTop || 0) + delta.top;
                    el.scrollLeft = (el.scrollLeft || 0) + delta.left;
                }
            }
            el.dispatchEvent(new EventCtor('scroll', { bubbles: false }));
            break;
        }
    }

    return {
        ok: true,
        action: normalizedAction,
        state: observeControlState(el),
    };
}
