/**
 * @jest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let mountLukerWindow;
let showUndoToast;
let toastr;

beforeAll(async () => {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    new Function('window', 'document', jqSource).call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;

    // JSDOM does not natively implement HTMLDialogElement.prototype.showModal/close.
    if (!HTMLDialogElement.prototype.showModal) {
        HTMLDialogElement.prototype.showModal = function () {
            this.setAttribute('open', '');
        };
    }
    if (!HTMLDialogElement.prototype.close) {
        HTMLDialogElement.prototype.close = function () {
            this.removeAttribute('open');
        };
    }

    const toastMod = await import('../public/scripts/luker-toast.js');
    toastr = toastMod.toastr;

    const winMod = await import('../public/scripts/luker-window.js');
    mountLukerWindow = winMod.mountLukerWindow;

    const undoMod = await import('../public/scripts/undo-toast.js');
    showUndoToast = undoMod.showUndoToast;
});

beforeEach(() => {
    toastr.remove();
    toastr.options = {
        positionClass: 'toast-top-center',
        hideDuration: 0,
        timeOut: 4000,
        extendedTimeOut: 10000,
        escapeHtml: true,
    };
});

afterEach(() => {
    toastr.remove();
    document.querySelectorAll('dialog.dw-layer').forEach(el => el.remove());
});

describe('luker-window.js top-layer toast reparenting', () => {
    test('lifts active minimized persistent toast into dialog.dw-layer on open and rescues it before layer.remove() on close', () => {
        const $task = toastr.info('Background sync running', 'Sync', { timeOut: 0, tapToDismiss: false });
        $task.find('.luker-toast-minimize-button')[0].click();
        expect($task.attr('data-toast-state')).toBe('minimized');

        const container = document.getElementById('toast-container');
        expect(container.parentElement).toBe(document.body);

        const handle = mountLukerWindow({
            label: 'Account',
            create: () => ({
                root: document.createElement('div'),
                render: () => {},
                destroy: () => {},
                busyJob: null,
                confirm: async () => true,
            }),
        });

        const dialog = document.querySelector('dialog.dw-layer[open]');
        expect(dialog).not.toBeNull();
        expect(dialog.contains(container)).toBe(true);
        expect(dialog.contains($task[0])).toBe(true);

        handle.close();

        // Closing dialog.dw-layer must rescue #toast-container back to document.body
        // instead of destroying active toasts when layer.remove() executes.
        expect(document.querySelector('dialog.dw-layer')).toBeNull();
        expect(document.body.contains(container)).toBe(true);
        expect(container.parentElement).toBe(document.body);
        expect(document.body.contains($task[0])).toBe(true);
        expect($task.attr('data-toast-state')).toBe('minimized');
    });

    test('clears background document selection before opening dialog.dw-layer', () => {
        const bgNode = document.createElement('div');
        bgNode.textContent = 'Selected background text';
        document.body.appendChild(bgNode);

        const range = document.createRange();
        range.selectNodeContents(bgNode);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        expect(sel.rangeCount).toBe(1);

        const handle = mountLukerWindow({
            label: 'Account',
            create: () => ({
                root: document.createElement('div'),
                render: () => {},
                destroy: () => {},
                busyJob: null,
                confirm: async () => true,
            }),
        });

        expect(sel.rangeCount).toBe(0);
        handle.close();
        bgNode.remove();
    });

    test('does not hijack Escape from IME composition or upper modal overlays even when target is document.body', async () => {
        const { openNativePopupDialog } = await import('../public/scripts/lib/popup-dialog.js');
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');
        const { createLukerSelect, isLukerSelectActive } = await import('../public/scripts/lens-shared/select.js');

        let sel;
        const handle = mountLukerWindow({
            label: 'Account',
            create: (root) => ({
                root,
                render: () => {
                    sel = createLukerSelect({
                        options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
                        value: 'a',
                    });
                    root.appendChild(sel);
                },
                destroy: () => {},
                busyJob: null,
                confirm: async () => true,
            }),
        });

        const dialog = document.querySelector('dialog.dw-layer[open]');
        expect(dialog).not.toBeNull();

        // IME composing Escape must not close window
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
        expect(document.querySelector('dialog.dw-layer[open]')).not.toBeNull();

        // Upper native popup dialog intercepts Escape even when dispatched on document.body
        const upperDlg = openNativePopupDialog({ content: document.createElement('div') });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(upperDlg.isClosed()).toBe(true);
        expect(document.querySelector('dialog.dw-layer[open]')).not.toBeNull();

        // Upper confirmDialog (.lw-dialog-backdrop) intercepts Escape even when dispatched on document.body
        const confirmPromise = confirmDialog(document.body, { title: 'Confirm over window' });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(document.querySelector('dialog.dw-layer[open]')).not.toBeNull();

        // Closing luker-window cleans up open child overlays inside layer
        sel.trigger.click();
        expect(isLukerSelectActive()).toBe(true);
        handle.close();
        expect(isLukerSelectActive()).toBe(false);
        expect(document.querySelector('dialog.dw-layer')).toBeNull();
    });

    test('closes mixed openNativePopupDialog and LukerWindow stacks strictly in LIFO order on Escape', async () => {
        const { openNativePopupDialog, getTopmostNativePopupDialog } = await import('../public/scripts/lib/popup-dialog.js');
        const closedOrder = [];

        const makeWindow = (label, id) => mountLukerWindow({
            label,
            create: (root) => ({
                root,
                render: () => {},
                destroy: () => closedOrder.push(id),
                busyJob: null,
                confirm: async () => true,
            }),
        });

        // Case 1: openNativePopupDialog underneath, LukerWindow on top
        const basePopup = openNativePopupDialog({
            content: document.createElement('div'),
            onClose: () => closedOrder.push('base-popup'),
        });
        const topWindow = makeWindow('Account', 'top-window');
        expect(getTopmostNativePopupDialog()).toBe(document.querySelector('dialog.dw-layer[open]'));

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await topWindow.closed;
        expect(closedOrder).toEqual(['top-window']);
        expect(basePopup.isClosed()).toBe(false);
        expect(getTopmostNativePopupDialog()).toBe(basePopup.dlg);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(basePopup.isClosed()).toBe(true);
        expect(closedOrder).toEqual(['top-window', 'base-popup']);

        // Case 2: LukerWindow underneath, openNativePopupDialog on top
        closedOrder.length = 0;
        const baseWindow = makeWindow('Data', 'base-window');
        const upperPopup = openNativePopupDialog({
            content: document.createElement('div'),
            onClose: () => closedOrder.push('upper-popup'),
        });
        expect(getTopmostNativePopupDialog()).toBe(upperPopup.dlg);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(upperPopup.isClosed()).toBe(true);
        expect(document.querySelectorAll('dialog.dw-layer[open]')).toHaveLength(1);
        expect(closedOrder).toEqual(['upper-popup']);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await baseWindow.closed;
        expect(closedOrder).toEqual(['upper-popup', 'base-window']);
        expect(document.querySelectorAll('dialog.dw-layer')).toHaveLength(0);

        // Case 3: Two stacked LukerWindows close strictly LIFO, one per Escape
        closedOrder.length = 0;
        const win1 = makeWindow('First', 'win-1');
        const win2 = makeWindow('Second', 'win-2');
        expect(document.querySelectorAll('dialog.dw-layer[open]')).toHaveLength(2);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await win2.closed;
        expect(closedOrder).toEqual(['win-2']);
        expect(document.querySelectorAll('dialog.dw-layer[open]')).toHaveLength(1);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await win1.closed;
        expect(closedOrder).toEqual(['win-2', 'win-1']);
        expect(document.querySelectorAll('dialog.dw-layer')).toHaveLength(0);
    });
});

describe('showUndoToast integration with modern toast engine', () => {
    test('renders without minimize or close buttons and settles cleanly on Undo click', async () => {
        const onUndo = jest.fn();
        const onCommit = jest.fn();
        const handle = showUndoToast({
            message: 'Deleted item',
            timeoutMs: 5000,
            onUndo,
            onCommit,
        });

        const toastEl = document.querySelector('#toast-container .toast');
        expect(toastEl).not.toBeNull();
        expect(toastEl.querySelectorAll('.luker-toast-minimize-button')).toHaveLength(0);
        expect(toastEl.querySelectorAll('.toast-close-button')).toHaveLength(0);

        const undoBtn = toastEl.querySelector('.prompt-manager-toggle-undo-button');
        expect(undoBtn).not.toBeNull();
        undoBtn.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(onUndo).toHaveBeenCalledTimes(1);
        expect(onCommit).not.toHaveBeenCalled();
        expect(handle.isSettled()).toBe(true);
        expect(document.querySelector('#toast-container .toast')).toBeNull();
    });
});

