/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    getTopmostNativePopupDialog,
    isAnyNativePopupOpen,
    openNativePopupDialog,
    popupButton,
    popupIconButton,
    popupSelect,
} from '../public/scripts/lib/popup-dialog.js';

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
});

describe('openNativePopupDialog', () => {
    test('mounts native <dialog class="popup popup--flush">, tracks open stack, and restores focus on close', () => {
        const trigger = document.createElement('button');
        trigger.textContent = 'Open';
        document.body.appendChild(trigger);
        trigger.focus();

        const content = document.createElement('div');
        content.textContent = 'Hello native popup';

        const handle = openNativePopupDialog({
            content,
            className: 'custom-modal',
            ariaLabel: 'Custom Modal',
        });

        expect(handle.dlg.tagName).toBe('DIALOG');
        expect(handle.dlg.classList.contains('popup')).toBe(true);
        expect(handle.dlg.classList.contains('popup--flush')).toBe(true);
        expect(handle.dlg.classList.contains('custom-modal')).toBe(true);
        expect(handle.dlg.getAttribute('aria-label')).toBe('Custom Modal');
        expect(handle.dlg.hasAttribute('open')).toBe(true);
        expect(isAnyNativePopupOpen()).toBe(true);
        expect(getTopmostNativePopupDialog()).toBe(handle.dlg);

        expect(handle.close()).toBe(true);
        expect(handle.close()).toBe(false);
        expect(handle.isClosed()).toBe(true);
        expect(document.querySelector('dialog.popup')).toBeNull();
        expect(isAnyNativePopupOpen()).toBe(false);
        expect(document.activeElement).toBe(trigger);
    });

    test('dismisses on backdrop click only when both mousedown and click land on <dialog> itself', () => {
        const inner = document.createElement('div');
        inner.textContent = 'Selectable text';
        const onDismiss = jest.fn();

        const handle = openNativePopupDialog({
            content: inner,
            closeOnBackdropClick: true,
            onDismiss: () => {
                onDismiss();
                handle.close();
            },
        });

        // Drag starting inside content and ending on backdrop must NOT dismiss
        inner.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        handle.dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onDismiss).not.toHaveBeenCalled();
        expect(handle.isClosed()).toBe(false);

        // True backdrop click (mousedown + click on dialog element) dismisses
        handle.dlg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        handle.dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(handle.isClosed()).toBe(true);
    });

    test('blocks Escape, cancel event, and backdrop click while canDismiss returns false', () => {
        let busy = true;
        const onDismiss = jest.fn();
        const inner = document.createElement('div');

        const handle = openNativePopupDialog({
            content: inner,
            canDismiss: () => !busy,
            closeOnBackdropClick: true,
            onDismiss: () => {
                onDismiss();
                handle.close();
            },
        });

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        handle.dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
        handle.dlg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        handle.dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onDismiss).not.toHaveBeenCalled();
        expect(handle.isClosed()).toBe(false);

        busy = false;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(handle.isClosed()).toBe(true);
    });

    test('stacked dialogs route Escape only to the topmost dialog and reparent #toast-container accurately', () => {
        const toastContainer = document.createElement('div');
        toastContainer.id = 'toast-container';
        const toastItem = document.createElement('div');
        toastItem.textContent = 'Live toast';
        toastContainer.appendChild(toastItem);
        document.body.appendChild(toastContainer);

        const first = openNativePopupDialog({ content: document.createElement('div') });
        expect(first.dlg.contains(toastContainer)).toBe(true);

        const second = openNativePopupDialog({ content: document.createElement('div') });
        expect(second.dlg.contains(toastContainer)).toBe(true);
        expect(getTopmostNativePopupDialog()).toBe(second.dlg);

        // First Escape closes only the topmost dialog
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(second.isClosed()).toBe(true);
        expect(first.isClosed()).toBe(false);
        expect(first.dlg.contains(toastContainer)).toBe(true);

        // Second Escape closes the lower dialog and restores #toast-container to body
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(first.isClosed()).toBe(true);
        expect(toastContainer.parentElement).toBe(document.body);
    });

    test('traps Tab and Shift+Tab focus within focusable controls', () => {
        const wrap = document.createElement('div');
        const firstBtn = popupButton('Cancel', () => {}, { ghost: true });
        const secondBtn = popupButton('Confirm', () => {}, { primary: true });
        wrap.append(firstBtn, secondBtn);

        const handle = openNativePopupDialog({ content: wrap });

        secondBtn.focus();
        const tabFwd = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        document.dispatchEvent(tabFwd);
        expect(tabFwd.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(firstBtn);

        const tabBack = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(tabBack);
        expect(tabBack.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(secondBtn);

        handle.close();
    });

    test('control helpers build native popup button, icon button, and select cleanly', () => {
        const onClick = jest.fn();
        const btn = popupButton('Save', onClick, { primary: true, small: true });
        expect(btn.classList.contains('popup-btn')).toBe(true);
        expect(btn.classList.contains('is-primary')).toBe(true);
        expect(btn.classList.contains('is-sm')).toBe(true);
        btn.click();
        expect(onClick).toHaveBeenCalledTimes(1);

        const icon = document.createElement('span');
        const iconBtn = popupIconButton(icon, 'Close', onClick);
        expect(iconBtn.classList.contains('popup-ibtn')).toBe(true);
        expect(iconBtn.getAttribute('aria-label')).toBe('Close');
        iconBtn.click();
        expect(onClick).toHaveBeenCalledTimes(2);

        const onChange = jest.fn();
        const sel = popupSelect([{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], 'b', onChange, { ariaLabel: 'Channel' });
        expect(sel.classList.contains('popup-select')).toBe(true);
        expect(sel.value).toBe('b');
        sel.value = 'a';
        sel.dispatchEvent(new Event('change'));
        expect(onChange).toHaveBeenCalledWith('a');
    });
});
