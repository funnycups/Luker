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

let pendingAnimationCallbacks = [];
let deferAnimations = false;

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    clamp: (v, min, max) => Math.min(max, Math.max(min, v)),
    focusWithoutVirtualKeyboard: (el) => el?.focus?.(),
    removeFromArray: (arr, item) => {
        const idx = arr.indexOf(item);
        if (idx !== -1) arr.splice(idx, 1);
    },
    runAfterAnimation: (_el, cb) => {
        if (deferAnimations) {
            pendingAnimationCallbacks.push(cb);
            return;
        }
        cb();
    },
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

    test('locks Popup.complete() during close animation, keeps dialog topmost until closed, and stops Escape bubbling', async () => {
        const { getTopmostNativePopupDialog } = await import('../public/scripts/lib/popup-dialog.js');
        deferAnimations = true;
        pendingAnimationCallbacks = [];
        let closeCount = 0;
        const docEscListener = jest.fn();
        document.addEventListener('keydown', docEscListener);
        try {
            const popup = new Popup('Body', POPUP_TYPE.CONFIRM, '', {
                onClose: () => { closeCount += 1; },
            });
            const showPromise = popup.show();
            // Flush opening animation
            while (pendingAnimationCallbacks.length) pendingAnimationCallbacks.shift()();

            // Escape inside popup does not bubble to document-level listeners
            popup.dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(docEscListener).not.toHaveBeenCalled();

            // First complete starts closing animation; second complete is ignored
            const p1 = popup.complete(POPUP_RESULT.AFFIRMATIVE);
            const p2 = popup.complete(POPUP_RESULT.CANCELLED);
            expect(popup.dlg.hasAttribute('closing')).toBe(true);
            expect(getTopmostNativePopupDialog()).toBe(popup.dlg);

            // Flush closing animation callbacks
            while (pendingAnimationCallbacks.length) await pendingAnimationCallbacks.shift()();
            expect(await p1).toBe(POPUP_RESULT.AFFIRMATIVE);
            expect(await p2).toBe(POPUP_RESULT.AFFIRMATIVE);
            expect(await showPromise).toBe(POPUP_RESULT.AFFIRMATIVE);
            expect(closeCount).toBe(1);
            expect(getTopmostNativePopupDialog()).toBeNull();
        } finally {
            deferAnimations = false;
            pendingAnimationCallbacks = [];
            document.removeEventListener('keydown', docEscListener);
        }
    });

    test('guards missing cropper canvas and unsupported customInputs on confirm', async () => {
        const errorSpy = jest.fn();
        const prevToastr = globalThis.toastr;
        const prevJQuery = globalThis.jQuery;
        const prevDollar = globalThis.$;
        const jqStub = () => ({ cropper: () => {}, data: () => undefined });
        globalThis.toastr = { options: {}, error: errorSpy };
        globalThis.jQuery = jqStub;
        globalThis.$ = jqStub;
        try {
            const cropPopup = new Popup('Crop', POPUP_TYPE.CROP, '', { cropImage: 'broken.png' });
            const cropPromise = cropPopup.show();
            const res = await cropPopup.complete(POPUP_RESULT.AFFIRMATIVE);
            expect(res).toBeUndefined();
            expect(errorSpy).toHaveBeenCalledTimes(1);
            await cropPopup.complete(POPUP_RESULT.CANCELLED);
            expect(await cropPromise).toBeNull();
        } finally {
            globalThis.toastr = prevToastr;
            globalThis.jQuery = prevJQuery;
            if (prevDollar === undefined) delete globalThis.$;
            else globalThis.$ = prevDollar;
        }

        const origCss = globalThis.CSS;
        if (!globalThis.CSS?.escape) {
            globalThis.CSS = { ...(origCss || {}), escape: (v) => String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&') };
        }
        try {
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const inputPopup = new Popup('Custom', POPUP_TYPE.TEXT, '', {
                customInputs: [
                    { id: 'field.one', label: 'Field One', type: 'text', defaultState: 'ok' },
                    { id: 'unsupported_field', label: 'Bad', type: /** @type {any} */ ('range') },
                ],
            });
            const p = inputPopup.show();
            await inputPopup.complete(POPUP_RESULT.AFFIRMATIVE);
            await p;
            expect(inputPopup.inputResults.get('field.one')).toBe('ok');
            expect(inputPopup.inputResults.has('unsupported_field')).toBe(false);
            warnSpy.mockRestore();
        } finally {
            if (!origCss) delete globalThis.CSS;
            else globalThis.CSS = origCss;
        }
    });

    test('blocks cancel event when CodeMirror panel or tooltip is active inside Popup', async () => {
        const editor = document.createElement('div');
        editor.className = 'cm-editor';
        const content = document.createElement('div');
        content.className = 'cm-content';
        content.tabIndex = 0;
        const panel = document.createElement('div');
        panel.className = 'cm-panels';
        editor.append(content, panel);

        const popup = new Popup(editor, POPUP_TYPE.TEXT);
        const showPromise = popup.show();
        content.focus();

        const cancelEvt = new Event('cancel', { cancelable: true });
        popup.dlg.dispatchEvent(cancelEvt);
        expect(cancelEvt.defaultPrevented).toBe(true);
        expect(Popup.util.isPopupOpen()).toBe(true);

        panel.remove();
        popup.dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
        expect(await showPromise).toBe(POPUP_RESULT.CANCELLED);
    });

    test('Popup.util.cancelTopmostPopup and requestTopmostNativePopupCancel obey allowEscapeClose, child overlay, and CodeMirror guards', async () => {
        const { requestTopmostNativePopupCancel } = await import('../public/scripts/lib/popup-dialog.js');

        // 1. Standard Popup cancels cleanly via requestTopmostNativePopupCancel / cancelTopmostPopup
        const regular = new Popup('Dismissible', POPUP_TYPE.TEXT);
        const regularPromise = regular.show();
        expect(requestTopmostNativePopupCancel(document)).toBe('handled');
        await expect(regularPromise).resolves.toBe(POPUP_RESULT.CANCELLED);

        // 2. Blocking Popup (allowEscapeClose: false) handles cancel without dismissing on single call
        const blocking = new Popup('Blocking', POPUP_TYPE.TEXT, '', { allowEscapeClose: false });
        const blockingPromise = blocking.show();
        expect(Popup.util.cancelTopmostPopup()).toBe(true);
        expect(Popup.util.isPopupOpen()).toBe(true);

        // Child overlay inside blocking popup defers cancel so child closes first
        const childPanel = document.createElement('div');
        childPanel.className = 'luker-select-panel';
        blocking.content.appendChild(childPanel);
        expect(requestTopmostNativePopupCancel(document)).toBe('deferred');
        expect(Popup.util.cancelTopmostPopup()).toBe(false);
        childPanel.remove();

        await blocking.completeCancelled();
        await expect(blockingPromise).resolves.toBe(POPUP_RESULT.CANCELLED);
    });
});
