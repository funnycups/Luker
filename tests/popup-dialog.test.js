/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    clearSelectionOutsideDialog,
    getTopmostNativePopupDialog,
    isAnyNativePopupOpen,
    openNativePopupDialog,
    popupButton,
    popupIconButton,
    popupSelect,
    registerOpenPopupDialog,
    requestTopmostNativePopupCancel,
    unregisterOpenPopupDialog,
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

    test('routes Escape to open luker-select context menu and dropdown panel before closing parent dialog', async () => {
        const { createLukerSelect } = await import('../public/scripts/lens-shared/select.js');
        const selectControl = createLukerSelect({
            options: [
                { value: 'alpha', label: 'Alpha' },
                { value: 'beta', label: 'Beta' },
            ],
            value: 'alpha',
            actions: {
                presetGroupCallbacks: {
                    getGroups: () => [{ id: 'g1', name: 'Group 1', parentId: null }],
                    getGroupForPreset: () => null,
                    assignToGroup: async () => {},
                    removeFromGroup: async () => {},
                    createGroup: async () => ({ id: 'g2', name: 'Group 2' }),
                    renameGroup: async () => {},
                    deleteGroup: async () => {},
                },
            },
        });

        const handle = openNativePopupDialog({ content: selectControl });
        selectControl.trigger.click();
        expect(handle.dlg.querySelector('.luker-select-panel')).not.toBeNull();

        const groupBtn = handle.dlg.querySelector('.luker-select-option__group');
        expect(groupBtn).not.toBeNull();
        groupBtn.click();
        expect(handle.dlg.querySelector('.luker-select-ctx-menu')).not.toBeNull();

        // 1st Escape: closes only context menu
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.dlg.querySelector('.luker-select-ctx-menu')).toBeNull();
        expect(handle.dlg.querySelector('.luker-select-panel')).not.toBeNull();
        expect(handle.isClosed()).toBe(false);

        // 2nd Escape: closes only luker-select panel
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.dlg.querySelector('.luker-select-panel')).toBeNull();
        expect(handle.isClosed()).toBe(false);

        // 3rd Escape: closes parent dialog
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isClosed()).toBe(true);
    });

    test('routes Escape to open luker-tag-input suggestions, AutoComplete menu, and open popovers before closing parent dialog', async () => {
        const { enhanceLukerTagInput } = await import('../public/scripts/lens-shared/tag-input.js');
        const wrap = document.createElement('div');
        const tagSelect = document.createElement('select');
        tagSelect.multiple = true;
        wrap.appendChild(tagSelect);
        const tagHandle = enhanceLukerTagInput(tagSelect, {
            getSuggestions: () => [{ text: 'dragon', count: 2 }],
        });

        const customPopover = document.createElement('div');
        customPopover.setAttribute('popover', 'auto');
        let popoverOpen = true;
        const origMatches = customPopover.matches.bind(customPopover);
        customPopover.matches = (sel) => (sel === ':popover-open' ? popoverOpen : origMatches(sel));
        wrap.appendChild(customPopover);

        const handle = openNativePopupDialog({ content: wrap });

        // Open popover blocks parent dialog dismissal on Escape
        const popEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(popEsc);
        expect(handle.isClosed()).toBe(false);
        popoverOpen = false;

        // Focus tag input to open tag suggestions, and mount an AutoComplete overlay inside dialog
        tagHandle.input.focus();
        expect(handle.dlg.querySelector('.luker-tag-suggestions')).not.toBeNull();

        const autoCompleteWrap = document.createElement('div');
        autoCompleteWrap.className = 'autoComplete-wrap';
        handle.dlg.appendChild(autoCompleteWrap);
        const onInputKeydownForAutoComplete = (evt) => {
            if (evt.key === 'Escape' && autoCompleteWrap.isConnected) {
                evt.preventDefault();
                evt.stopPropagation();
                autoCompleteWrap.remove();
            }
        };
        tagHandle.input.addEventListener('keydown', onInputKeydownForAutoComplete);

        // Escape while AutoComplete is open closes only AutoComplete
        tagHandle.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(autoCompleteWrap.isConnected).toBe(false);
        expect(handle.dlg.querySelector('.luker-tag-suggestions')).not.toBeNull();
        expect(handle.isClosed()).toBe(false);

        // Next Escape closes luker-tag-input suggestions
        tagHandle.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.dlg.querySelector('.luker-tag-suggestions')).toBeNull();
        expect(handle.isClosed()).toBe(false);

        // Final Escape closes parent dialog
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isClosed()).toBe(true);
    });

    test('closing parent dialog cleans up open luker-select panels and detaches their global document listeners', async () => {
        const { createLukerSelect, isLukerSelectActive } = await import('../public/scripts/lens-shared/select.js');
        const selectControl = createLukerSelect({
            options: [
                { value: 'one', label: 'One' },
                { value: 'two', label: 'Two' },
            ],
            value: 'one',
        });

        const handle = openNativePopupDialog({ content: selectControl });
        selectControl.trigger.click();
        expect(isLukerSelectActive(handle.dlg)).toBe(true);

        // Close dialog directly without closing the dropdown first
        handle.close();
        expect(isLukerSelectActive()).toBe(false);

        // Subsequent global ArrowDown / Escape events must not be hijacked by leaked listeners
        const arrowEvent = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
        document.dispatchEvent(arrowEvent);
        expect(arrowEvent.defaultPrevented).toBe(false);

        const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(escEvent);
        expect(escEvent.defaultPrevented).toBe(false);
    });

    test('blocks Escape for nested .lw-dialog-backdrop, .select2-container--open, and visible toolcool-color-picker and cleans them on close', async () => {
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');
        const content = document.createElement('div');
        const picker = document.createElement('toolcool-color-picker');
        picker.state = { isPopupVisible: true };
        const s2 = document.createElement('span');
        s2.className = 'select2-container select2-container--open';
        content.append(picker, s2);

        const handle = openNativePopupDialog({ content });

        // Open toolcool-color-picker blocks parent dialog Escape
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isClosed()).toBe(false);

        // Closing parent dialog resets visible color picker state
        picker.state.isPopupVisible = false;
        // .select2-container--open still blocks Escape
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isClosed()).toBe(false);
        s2.classList.remove('select2-container--open');

        // Nested confirmDialog (.lw-dialog-backdrop) inside dialog receives Escape first
        const confirmPromise = confirmDialog(handle.dlg, { title: 'Confirm nested' });
        expect(handle.dlg.querySelector('.lw-dialog-backdrop')).not.toBeNull();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(handle.dlg.querySelector('.lw-dialog-backdrop')).toBeNull();
        expect(handle.isClosed()).toBe(false);

        // Closing parent dialog forcefully dismisses nested .lw-dialog-backdrop and resets picker
        picker.state.isPopupVisible = true;
        const secondConfirm = confirmDialog(handle.dlg, { title: 'Auto dismissed' });
        handle.close();
        expect(await secondConfirm).toBe(false);
        expect(picker.state.isPopupVisible).toBe(false);
    });

    test('confirmDialog routes Escape to child luker-select before dismissing itself', async () => {
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');
        const { createLukerSelect } = await import('../public/scripts/lens-shared/select.js');

        const confirmPromise = confirmDialog(document.body, { title: 'With select' });
        const backdrop = document.querySelector('.lw-dialog-backdrop');
        expect(backdrop).not.toBeNull();

        const sel = createLukerSelect({
            options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
            value: 'a',
        });
        backdrop.querySelector('.lw-dialog-body').appendChild(sel);
        sel.trigger.click();
        expect(backdrop.querySelector('.luker-select-panel')).not.toBeNull();

        // 1st Escape closes luker-select, keeps confirmDialog open
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(backdrop.querySelector('.luker-select-panel')).toBeNull();
        expect(backdrop.isConnected).toBe(true);

        // 2nd Escape closes confirmDialog
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(backdrop.isConnected).toBe(false);
    });

    test('openWorkspaceInPopup yields Escape to IME, upper modals, and child overlays and cleans up on close', async () => {
        const { openWorkspaceInPopup } = await import('../public/scripts/lens-shared/workspace-popup.js');
        const { createLukerSelect, isLukerSelectActive } = await import('../public/scripts/lens-shared/select.js');
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');

        let sel;
        const ws = openWorkspaceInPopup({
            id: 'test-ws',
            title: 'Test WS',
            mount: (container) => {
                sel = createLukerSelect({
                    options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }],
                    value: 'x',
                });
                container.appendChild(sel);
                return { destroy: () => {} };
            },
        });
        expect(document.querySelector('.lw-ws-popup')).not.toBeNull();

        // IME composing Escape must not close workspace popup
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
        expect(document.querySelector('.lw-ws-popup')).not.toBeNull();

        // Upper native popup dialog intercepts Escape before workspace popup
        const upperDlg = openNativePopupDialog({ content: document.createElement('div') });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(upperDlg.isClosed()).toBe(true);
        expect(document.querySelector('.lw-ws-popup')).not.toBeNull();

        // Upper confirmDialog intercepts Escape before workspace popup
        const confirmPromise = confirmDialog(document.body, { title: 'Above WS' });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(document.querySelector('.lw-ws-popup')).not.toBeNull();

        // Open child luker-select receives Escape before workspace popup
        sel.trigger.click();
        expect(isLukerSelectActive()).toBe(true);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(isLukerSelectActive()).toBe(false);
        expect(document.querySelector('.lw-ws-popup')).not.toBeNull();

        // Programmatic close cleans up any still-open child overlay
        sel.trigger.click();
        expect(isLukerSelectActive()).toBe(true);
        ws.close();
        expect(isLukerSelectActive()).toBe(false);
        expect(document.querySelector('.lw-ws-popup')).toBeNull();
    });

    test('stacked openWorkspaceInPopup instances close strictly one per Escape in LIFO order', async () => {
        const { openWorkspaceInPopup, closeAllWorkspacePopups } = await import('../public/scripts/lens-shared/workspace-popup.js');
        const destroyed = [];
        try {
            openWorkspaceInPopup({
                id: 'ws-first',
                title: 'First WS',
                mount: () => ({ destroy: () => destroyed.push('ws-first') }),
            });
            openWorkspaceInPopup({
                id: 'ws-second',
                title: 'Second WS',
                mount: () => ({ destroy: () => destroyed.push('ws-second') }),
            });

            expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(2);

            // 1st Escape closes only the topmost workspace popup
            const firstEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            document.dispatchEvent(firstEsc);
            expect(firstEsc.defaultPrevented).toBe(true);
            expect(destroyed).toEqual(['ws-second']);
            expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(1);
            expect(document.querySelector('.lw-ws-popup[data-workspace="ws-first"]')).not.toBeNull();

            // 2nd Escape closes the remaining lower workspace popup
            const secondEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            document.dispatchEvent(secondEsc);
            expect(secondEsc.defaultPrevented).toBe(true);
            expect(destroyed).toEqual(['ws-second', 'ws-first']);
            expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(0);
        } finally {
            closeAllWorkspacePopups();
        }
    });

    test('openNativePopupDialog, confirmDialog, and openWorkspaceInPopup yield Escape to CodeMirror panels and tooltips', async () => {
        const { openWorkspaceInPopup, closeAllWorkspacePopups } = await import('../public/scripts/lens-shared/workspace-popup.js');
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');

        const makeEditorWithPanel = () => {
            const editor = document.createElement('div');
            editor.className = 'cm-editor';
            const content = document.createElement('div');
            content.className = 'cm-content';
            const panel = document.createElement('div');
            panel.className = 'cm-panels';
            editor.append(content, panel);
            return { editor, content, panel };
        };

        // 1. openNativePopupDialog yields Escape when CodeMirror panel is open
        const ed1 = makeEditorWithPanel();
        ed1.content.tabIndex = 0;
        const dlgHandle = openNativePopupDialog({ content: ed1.editor });
        ed1.content.focus();
        ed1.content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(dlgHandle.isClosed()).toBe(false);
        dlgHandle.dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
        expect(dlgHandle.isClosed()).toBe(false);
        ed1.panel.remove();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(dlgHandle.isClosed()).toBe(true);

        // 2. confirmDialog yields Escape when CodeMirror tooltip is open
        const ed2 = makeEditorWithPanel();
        ed2.panel.className = 'cm-tooltip';
        const confirmPromise = confirmDialog(document.body, { title: 'Editor confirm' });
        const backdrop = document.querySelector('.lw-dialog-backdrop');
        backdrop.querySelector('.lw-dialog-body').appendChild(ed2.editor);
        ed2.content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(backdrop.isConnected).toBe(true);
        ed2.panel.remove();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);

        // 3. openWorkspaceInPopup yields Escape when CodeMirror panel is open
        const ed3 = makeEditorWithPanel();
        try {
            openWorkspaceInPopup({
                id: 'cm-ws',
                title: 'CM Workspace',
                mount: (body) => {
                    body.appendChild(ed3.editor);
                    return { destroy: () => {} };
                },
            });
            ed3.content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(document.querySelector('.lw-ws-popup')).not.toBeNull();
            ed3.panel.remove();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(document.querySelector('.lw-ws-popup')).toBeNull();
        } finally {
            closeAllWorkspacePopups();
        }
    });

    test('confirmDialog mounts inside topmost open native <dialog> when host is omitted', async () => {
        const { confirmDialog } = await import('../public/scripts/lens-shared/ui.js');
        const dlgHandle = openNativePopupDialog({ content: document.createElement('div') });
        const confirmPromise = confirmDialog({ title: 'Nested top layer' });
        const backdrop = dlgHandle.dlg.querySelector('.lw-dialog-backdrop');
        expect(backdrop).not.toBeNull();
        expect(document.body.querySelector(':scope > .lw-dialog-backdrop')).toBeNull();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(dlgHandle.isClosed()).toBe(false);
        dlgHandle.close();
    });

    test('clears background document selection before showModal while preserving selection inside the dialog', () => {
        const bgText = document.createElement('p');
        bgText.textContent = 'Background chat message';
        document.body.appendChild(bgText);

        const bgRange = document.createRange();
        bgRange.selectNodeContents(bgText);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(bgRange);
        expect(sel.rangeCount).toBe(1);

        const inner = document.createElement('div');
        inner.textContent = 'Modal body text';
        const handle = openNativePopupDialog({ content: inner });
        expect(sel.rangeCount).toBe(0);

        // Selection inside the dialog itself must be preserved.
        const innerRange = document.createRange();
        innerRange.selectNodeContents(inner);
        sel.addRange(innerRange);
        expect(sel.rangeCount).toBe(1);
        clearSelectionOutsideDialog(handle.dlg);
        expect(sel.rangeCount).toBe(1);

        // Selection spanning outside and inside the dialog must be cleared.
        const crossRange = document.createRange();
        crossRange.setStart(bgText.firstChild, 0);
        crossRange.setEnd(inner.firstChild, 5);
        sel.removeAllRanges();
        sel.addRange(crossRange);
        expect(sel.rangeCount).toBe(1);
        clearSelectionOutsideDialog(handle.dlg);
        expect(sel.rangeCount).toBe(0);

        handle.close();
    });

    test('requestTopmostNativePopupCancel invokes explicit cancel handler, skips closing dialogs, and defers to child overlays', async () => {
        const { createLukerSelect } = await import('../public/scripts/lens-shared/select.js');
        expect(requestTopmostNativePopupCancel(document)).toBe('none');

        // Blocking openNativePopupDialog handles (swallows) cancel without closing
        let allowClose = false;
        const onDismiss = jest.fn();
        const blocking = openNativePopupDialog({
            content: document.createElement('div'),
            canDismiss: () => allowClose,
            onDismiss: () => {
                onDismiss();
                blocking.close();
            },
        });
        expect(requestTopmostNativePopupCancel(document)).toBe('handled');
        expect(onDismiss).not.toHaveBeenCalled();
        expect(blocking.isClosed()).toBe(false);

        // Registered <dialog> with explicit onCancel on top (mirrors Popup.show)
        const customDlg = document.createElement('dialog');
        customDlg.setAttribute('open', '');
        const sel = createLukerSelect({
            options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
            value: 'a',
        });
        customDlg.appendChild(sel);
        document.body.appendChild(customDlg);
        const onCustomCancel = jest.fn(() => {
            customDlg.setAttribute('closing', '');
            return true;
        });
        registerOpenPopupDialog(customDlg, { onCancel: onCustomCancel });

        // Open child select defers cancel so child overlay handles Escape first
        sel.trigger.click();
        expect(requestTopmostNativePopupCancel(document)).toBe('deferred');
        expect(onCustomCancel).not.toHaveBeenCalled();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(customDlg.querySelector('.luker-select-panel')).toBeNull();

        // With no child overlay, custom cancel handler runs and marks dialog closing
        expect(requestTopmostNativePopupCancel(document)).toBe('handled');
        expect(onCustomCancel).toHaveBeenCalledTimes(1);

        // While the top dialog is mid-closing animation, repeat cancel presses are swallowed without leaking
        expect(getTopmostNativePopupDialog()).toBe(customDlg);
        expect(requestTopmostNativePopupCancel(document)).toBe('handled');
        expect(onCustomCancel).toHaveBeenCalledTimes(1);

        // Once unregistered, the lower dialog becomes topmost and handles cancel
        unregisterOpenPopupDialog(customDlg);
        customDlg.remove();
        expect(getTopmostNativePopupDialog()).toBe(blocking.dlg);
        allowClose = true;
        expect(requestTopmostNativePopupCancel(document)).toBe('handled');
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(blocking.isClosed()).toBe(true);
    });
});
