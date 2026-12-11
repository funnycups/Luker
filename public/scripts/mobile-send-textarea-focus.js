export const SEND_TEXTAREA_PRESERVE_FOCUS_SELECTOR = [
    '.qr--button',
    '#qr--bar .menu_button:not(#qr--popoutTrigger)',
    '.ctx-menu .ctx-item',
    '#send_but',
    '#mes_continue',
    '#mes_impersonate',
].join(', ');

const installedGuards = new WeakMap();

/**
 * Resolves the Element associated with an event target (including Text nodes).
 * @param {EventTarget|null} target
 * @returns {Element|null}
 */
function getTargetElement(target) {
    if (target instanceof Element) {
        return target;
    }
    if (target instanceof Node) {
        return target.parentElement;
    }
    return null;
}

/**
 * Finds the nearest composer or quick-reply control that should preserve
 * `#send_textarea` focus when tapped while the user is already typing.
 * @param {EventTarget|null} target
 * @returns {Element|null}
 */
function findPreserveFocusControl(target) {
    const element = getTargetElement(target);
    return element ? element.closest(SEND_TEXTAREA_PRESERVE_FOCUS_SELECTOR) : null;
}

/**
 * Guards `#send_textarea` against unsolicited programmatic `.focus()` calls on
 * mobile so background transitions (such as chat loads) do not auto-open the
 * virtual keyboard, while preserving focus when the user taps Quick Reply or
 * composer action buttons while `#send_textarea` is already focused.
 *
 * @param {HTMLElement|null|undefined} textarea
 * @param {{ isMobile?: boolean, doc?: Document }} [options]
 * @returns {{ dispose: () => void }}
 */
export function installMobileSendTextareaFocusGuard(textarea, { isMobile = false, doc = textarea?.ownerDocument ?? document } = {}) {
    if (!(textarea instanceof HTMLElement) || !isMobile || !doc) {
        return { dispose() {} };
    }

    const existing = installedGuards.get(textarea);
    if (existing) {
        return existing;
    }

    const originalFocus = textarea.focus;
    const hasOwnFocus = Object.prototype.hasOwnProperty.call(textarea, 'focus');
    let preservedControl = null;
    let preservingClickDepth = 0;

    function onPressStart(event) {
        const control = findPreserveFocusControl(event.target);
        if (!control) {
            preservedControl = null;
            return;
        }

        if (event.type === 'mousedown') {
            if (doc.activeElement === textarea) {
                preservedControl = control;
            } else if (preservedControl !== control) {
                preservedControl = null;
            }

            if (
                preservedControl === control
                && !event.ctrlKey
                && !event.metaKey
                && event.button === 0
            ) {
                event.preventDefault();
            }
            return;
        }

        // Start of a new touch/pointer gesture: only arm preservation when
        // `#send_textarea` is actively focused right now.
        preservedControl = doc.activeElement === textarea ? control : null;
    }

    function onPressCancel() {
        preservedControl = null;
    }

    function onClickCapture(event) {
        const targetElement = getTargetElement(event.target);
        if (!preservedControl || !targetElement || !preservedControl.contains(targetElement)) {
            return;
        }

        preservedControl = null;
        preservingClickDepth += 1;

        if (doc.activeElement !== textarea && textarea.isConnected) {
            originalFocus.call(textarea);
        }

        queueMicrotask(() => {
            preservingClickDepth = Math.max(0, preservingClickDepth - 1);
        });
    }

    textarea.focus = function (...args) {
        if (preservingClickDepth > 0) {
            return originalFocus.apply(this, args);
        }
    };

    const passiveCapture = { capture: true, passive: true };
    doc.addEventListener('pointerdown', onPressStart, passiveCapture);
    doc.addEventListener('touchstart', onPressStart, passiveCapture);
    doc.addEventListener('mousedown', onPressStart, true);
    doc.addEventListener('pointercancel', onPressCancel, passiveCapture);
    doc.addEventListener('touchcancel', onPressCancel, passiveCapture);
    doc.addEventListener('click', onClickCapture, true);

    const handle = {
        dispose() {
            if (installedGuards.get(textarea) !== handle) {
                return;
            }
            installedGuards.delete(textarea);
            doc.removeEventListener('pointerdown', onPressStart, passiveCapture);
            doc.removeEventListener('touchstart', onPressStart, passiveCapture);
            doc.removeEventListener('mousedown', onPressStart, true);
            doc.removeEventListener('pointercancel', onPressCancel, passiveCapture);
            doc.removeEventListener('touchcancel', onPressCancel, passiveCapture);
            doc.removeEventListener('click', onClickCapture, true);
            preservedControl = null;
            preservingClickDepth = 0;

            if (hasOwnFocus) {
                textarea.focus = originalFocus;
            } else {
                delete textarea.focus;
            }
        },
    };

    installedGuards.set(textarea, handle);
    return handle;
}
