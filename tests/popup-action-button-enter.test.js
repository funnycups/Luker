/**
 * Keyboard Enter contract for action-only Popup customButtons (without `result`).
 *
 * @jest-environment jsdom
 */

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';

jest.unstable_mockModule('../public/lib/dialog-polyfill.esm.js', () => ({
    default: {
        registerDialog: (dlg) => {
            dlg.showModal = () => dlg.setAttribute('open', '');
            dlg.close = () => dlg.removeAttribute('open');
        },
        reposition: () => {},
    },
}));

let sendOnEnterEnabled = false;

jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    shouldSendOnEnter: () => sendOnEnterEnabled,
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, part, i) => acc + part + (i < values.length ? String(values[i]) : ''), ''),
}));

jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: {},
    toastPositionClasses: {},
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    clamp: (v, min, max) => Math.min(max, Math.max(min, v)),
    focusWithoutVirtualKeyboard: (el) => el?.focus?.(),
    removeFromArray: (arr, item) => {
        const idx = arr.indexOf(item);
        if (idx !== -1) arr.splice(idx, 1);
    },
    runAfterAnimation: (_el, cb) => cb(),
    uuidv4: () => 'popup-test-id',
}));

let Popup;
let POPUP_TYPE;
let POPUP_RESULT;

beforeAll(async () => {
    globalThis.jQuery ??= class {};
    globalThis.toastr ??= { options: {} };
    globalThis.ResizeObserver ??= class {
        observe() {}
        disconnect() {}
    };
    ({ Popup, POPUP_TYPE, POPUP_RESULT } = await import('../public/scripts/popup.js'));
});

beforeEach(() => {
    document.body.innerHTML = `
        <template id="popup_template">
            <dialog class="popup">
                <div class="popup-body">
                    <div class="popup-content"></div>
                    <textarea class="popup-input"></textarea>
                    <div class="popup-inputs"></div>
                    <div class="popup-crop-wrap"><img class="popup-crop-image" /></div>
                </div>
                <div class="popup-controls">
                    <div class="menu_button popup-button-ok result-control" data-result="1" tabindex="0">OK</div>
                    <div class="menu_button popup-button-cancel result-control" data-result="0" tabindex="0">Cancel</div>
                </div>
                <div class="popup-button-close"></div>
            </dialog>
        </template>
    `;
});

describe('Popup customButtons keyboard Enter handling', () => {
    test('pressing Enter on an action-only customButton invokes its action without closing the popup', async () => {
        const onAction = jest.fn();
        const popup = new Popup('Body', POPUP_TYPE.TEXT, '', {
            okButton: 'Got it',
            cancelButton: false,
            customButtons: [
                { text: 'AI Diagnose & Fix', classes: ['action-only-btn'], action: onAction },
                { text: 'Edit', result: POPUP_RESULT.CUSTOM2 },
            ],
        });

        const showPromise = popup.show();
        const completeSpy = jest.spyOn(popup, 'complete');

        const actionBtn = popup.dlg.querySelector('.action-only-btn');
        expect(actionBtn).toBeTruthy();
        actionBtn.focus();
        actionBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

        expect(onAction).toHaveBeenCalledTimes(1);
        expect(completeSpy).not.toHaveBeenCalled();

        // Pressing Enter on a button with a numeric result still closes the popup with that result
        const editBtn = popup.dlg.querySelector(`[data-result="${POPUP_RESULT.CUSTOM2}"]`);
        editBtn.focus();
        editBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

        const result = await showPromise;
        expect(result).toBe(POPUP_RESULT.CUSTOM2);
    });

    test('supports danger, flush, className, ariaLabel, backdrop click dismissal, and focus restoration', async () => {
        const trigger = document.createElement('button');
        trigger.textContent = 'Trigger';
        document.body.appendChild(trigger);
        trigger.focus();

        const popup = new Popup('<p>Delete backup?</p>', POPUP_TYPE.CONFIRM, '', {
            danger: true,
            flush: true,
            className: 'custom-a custom-b',
            ariaLabel: 'Delete confirmation',
            closeOnBackdropClick: true,
        });

        const showPromise = popup.show();
        expect(popup.dlg.classList.contains('popup--danger')).toBe(true);
        expect(popup.dlg.classList.contains('popup--flush')).toBe(true);
        expect(popup.dlg.classList.contains('custom-a')).toBe(true);
        expect(popup.dlg.classList.contains('custom-b')).toBe(true);
        expect(popup.dlg.getAttribute('aria-label')).toBe('Delete confirmation');
        expect(Popup.util.isPopupOpen()).toBe(true);

        // Drag from inside popup body onto backdrop must NOT dismiss
        popup.content.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        popup.dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(Popup.util.isPopupOpen()).toBe(true);

        // Direct backdrop click dismisses with CANCELLED and restores focus
        popup.dlg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        popup.dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await expect(showPromise).resolves.toBe(POPUP_RESULT.CANCELLED);
        expect(Popup.util.isPopupOpen()).toBe(false);
        expect(document.activeElement).toBe(trigger);
    });

    test('hides empty .popup-controls when TEXT popup suppresses all buttons', async () => {
        const popup = new Popup('<div>Custom body</div>', POPUP_TYPE.TEXT, '', {
            flush: true,
            okButton: false,
            cancelButton: false,
        });
        expect(popup.buttonControls.style.display).toBe('none');
        const p = popup.show();
        await popup.completeCancelled();
        await p;
    });

    test('ignores Enter during IME composition (isComposing or keyCode 229) in single-line INPUT popups', async () => {
        sendOnEnterEnabled = true;
        try {
            const popup = new Popup('Rename preset', POPUP_TYPE.INPUT, 'initial', { rows: 1 });
            // Ensure mainInput acts as a result-control matching real index.html template
            popup.mainInput.classList.add('result-control');
            popup.mainInput.setAttribute('data-result', String(POPUP_RESULT.AFFIRMATIVE));

            const showPromise = popup.show();
            const completeSpy = jest.spyOn(popup, 'complete');
            popup.mainInput.focus();
            popup.mainInput.value = 'zhongwen';

            popup.mainInput.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter',
                isComposing: true,
                bubbles: true,
                cancelable: true,
            }));
            expect(completeSpy).not.toHaveBeenCalled();
            expect(Popup.util.isPopupOpen()).toBe(true);

            popup.mainInput.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter',
                keyCode: 229,
                bubbles: true,
                cancelable: true,
            }));
            expect(completeSpy).not.toHaveBeenCalled();
            expect(Popup.util.isPopupOpen()).toBe(true);

            // Committed text followed by normal Enter submits and closes popup
            popup.mainInput.value = '中文预设';
            popup.mainInput.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter',
                bubbles: true,
                cancelable: true,
            }));
            await expect(showPromise).resolves.toBe('中文预设');
        } finally {
            sendOnEnterEnabled = false;
        }
    });
});
