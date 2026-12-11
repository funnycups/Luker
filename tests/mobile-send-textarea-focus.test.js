/**
 * @jest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { installMobileSendTextareaFocusGuard } from '../public/scripts/mobile-send-textarea-focus.js';

function flushMicrotasks() {
    return new Promise(resolve => queueMicrotask(resolve));
}

describe('mobile send_textarea focus guard', () => {
    let textarea;
    let qrButton;
    let qrLabel;
    let sendButton;
    let continueButton;
    let impersonateButton;
    let ctxItem;
    let outsideButton;
    let guard;

    beforeEach(() => {
        document.body.innerHTML = `
            <div id="chat">
                <button id="outside_btn" type="button">Outside</button>
            </div>
            <div id="send_form">
                <div id="qr--bar">
                    <div class="qr--buttons">
                        <div class="qr--button menu_button" tabindex="0">
                            <div class="qr--button-label">ActionTag</div>
                        </div>
                    </div>
                </div>
                <div id="nonQRFormItems">
                    <textarea id="send_textarea"></textarea>
                    <div id="rightSendForm">
                        <div id="mes_impersonate" class="interactable" tabindex="0"></div>
                        <div id="mes_continue" class="interactable" tabindex="0"></div>
                        <div id="send_but" class="interactable" tabindex="0"></div>
                    </div>
                </div>
            </div>
            <ul class="ctx-menu">
                <li class="list-group-item ctx-item" tabindex="0">SubQR</li>
            </ul>
        `;
        textarea = document.getElementById('send_textarea');
        qrButton = document.querySelector('.qr--button');
        qrLabel = document.querySelector('.qr--button-label');
        sendButton = document.getElementById('send_but');
        continueButton = document.getElementById('mes_continue');
        impersonateButton = document.getElementById('mes_impersonate');
        ctxItem = document.querySelector('.ctx-menu .ctx-item');
        outsideButton = document.getElementById('outside_btn');
        guard = null;
    });

    afterEach(() => {
        guard?.dispose();
        guard = null;
        document.body.innerHTML = '';
    });

    test('blocks unsolicited programmatic focus on mobile when #send_textarea is not focused', () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        outsideButton.focus();
        expect(document.activeElement).toBe(outsideButton);

        textarea.focus();
        expect(document.activeElement).toBe(outsideButton);
    });

    test('does not interfere with programmatic focus on desktop', () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: false });
        outsideButton.focus();
        expect(document.activeElement).toBe(outsideButton);

        textarea.focus();
        expect(document.activeElement).toBe(textarea);
    });

    test('prevents mousedown blur and allows synchronous refocus when tapping a Quick Reply button while focused', async () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });

        // Simulate native user focus on #send_textarea (bypasses JS textarea.focus()).
        HTMLElement.prototype.focus.call(textarea);
        expect(document.activeElement).toBe(textarea);

        let focusInsideClick = null;
        let focusInsideNestedSendClick = null;
        sendButton.addEventListener('click', () => {
            textarea.focus();
            focusInsideNestedSendClick = document.activeElement;
        });
        qrButton.addEventListener('click', () => {
            textarea.focus();
            focusInsideClick = document.activeElement;
            sendButton.click();
        });

        // Press on child label text node (mirrors iOS/touch target quirks).
        const labelTextNode = qrLabel.firstChild;
        labelTextNode.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));

        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
        qrLabel.dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(true);

        qrLabel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(focusInsideClick).toBe(textarea);
        expect(focusInsideNestedSendClick).toBe(textarea);
        expect(document.activeElement).toBe(textarea);

        // After the click microtask completes, unsolicited programmatic focus is blocked again.
        await flushMicrotasks();
        outsideButton.focus();
        expect(document.activeElement).toBe(outsideButton);
        textarea.focus();
        expect(document.activeElement).toBe(outsideButton);
    });

    test('restores focus synchronously inside click when browser blurs before click (iOS WebKit tap)', async () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        HTMLElement.prototype.focus.call(textarea);
        expect(document.activeElement).toBe(textarea);

        let activeDuringSlashClick = null;
        qrButton.addEventListener('click', () => {
            // Slash-command QRs do not call ta.focus() themselves.
            activeDuringSlashClick = document.activeElement;
        });

        qrButton.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        // Simulate iOS WebKit blurring the textarea during touchend before mousedown/click.
        qrButton.focus();
        expect(document.activeElement).toBe(qrButton);

        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
        qrButton.dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(true);

        qrButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(activeDuringSlashClick).toBe(textarea);
        expect(document.activeElement).toBe(textarea);

        await flushMicrotasks();
        outsideButton.focus();
        textarea.focus();
        expect(document.activeElement).toBe(outsideButton);
    });

    test('preserves focus when tapping composer action buttons and QR context menu items', async () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });

        for (const control of [sendButton, continueButton, impersonateButton, ctxItem]) {
            HTMLElement.prototype.focus.call(textarea);
            expect(document.activeElement).toBe(textarea);

            control.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
            const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
            control.dispatchEvent(mouseDown);
            expect(mouseDown.defaultPrevented).toBe(true);

            // Even if focus slipped onto the control, click restores it.
            control.focus();
            control.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
            expect(document.activeElement).toBe(textarea);
            await flushMicrotasks();
        }
    });

    test('does not prevent default or focus #send_textarea when tapping Quick Reply while unfocused', async () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        outsideButton.focus();
        expect(document.activeElement).toBe(outsideButton);

        qrButton.addEventListener('click', () => {
            textarea.focus();
        });

        qrButton.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
        qrButton.dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(false);

        qrButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(document.activeElement).toBe(outsideButton);
        await flushMicrotasks();
    });

    test('clears armed focus preservation on cancel, outside press, or fresh tap after blur', async () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        HTMLElement.prototype.focus.call(textarea);

        // 1. Touch cancelled (e.g. horizontal scroll on #qr--bar).
        qrButton.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        document.dispatchEvent(new Event('touchcancel', { bubbles: true }));
        outsideButton.focus();
        qrButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(document.activeElement).toBe(outsideButton);

        // 2. Dragged off without click, keyboard dismissed externally, then tapped again on same QR button.
        HTMLElement.prototype.focus.call(textarea);
        qrButton.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        textarea.blur();
        expect(document.activeElement).toBe(document.body);

        // New tap starts while textarea is no longer focused -> must NOT refocus.
        qrButton.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
        qrButton.dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(false);
        qrButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
        expect(document.activeElement).toBe(document.body);
        await flushMicrotasks();
    });

    test('does not prevent default on Ctrl+mousedown or secondary mouse buttons', () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        HTMLElement.prototype.focus.call(textarea);

        const ctrlDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
        qrButton.dispatchEvent(ctrlDown);
        expect(ctrlDown.defaultPrevented).toBe(false);

        const rightDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
        qrButton.dispatchEvent(rightDown);
        expect(rightDown.defaultPrevented).toBe(false);
    });

    test('dispose restores original focus method and detaches listeners', () => {
        guard = installMobileSendTextareaFocusGuard(textarea, { isMobile: true });
        outsideButton.focus();
        textarea.focus();
        expect(document.activeElement).toBe(outsideButton);

        guard.dispose();
        guard = null;

        textarea.focus();
        expect(document.activeElement).toBe(textarea);

        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
        qrButton.dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(false);
    });
});
