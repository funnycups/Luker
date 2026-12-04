/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    confirmDialog,
    ensureDialogStyles,
    promptDialog,
} from '../../public/scripts/lens-shared/ui.js';
import { mountNotesPanel } from '../../public/scripts/extensions/orchestrator/notes-panel.js';
import {
    resetNotesFloorStateInstanceForTesting,
    __resetNotesChangeListenersForTesting,
} from '../../public/scripts/extensions/orchestrator/loop-runtime.js';

function makeFakeCreateFloorState() {
    let updateCalls = 0;
    const factory = async (_opts) => {
        let data = {};
        return {
            ready: async () => {},
            get: async () => ({ ok: true, state: data }),
            update: async (reducer, _opts) => {
                updateCalls++;
                const next = await reducer(data);
                if (next && typeof next === 'object' && !Array.isArray(next)) {
                    data = next;
                }
                return { ok: true, updated: true };
            },
        };
    };
    factory.getUpdateCalls = () => updateCalls;
    factory.resetUpdateCalls = () => { updateCalls = 0; };
    return factory;
}

async function flushUi() {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
    await new Promise(resolve => setTimeout(resolve, 0));
}

describe('promptDialog & enhanced confirmDialog shared modal primitives', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        delete document.documentElement.dataset.theme;
        delete document.documentElement.dataset.themeLuminance;
    });

    afterEach(() => {
        document.body.innerHTML = '';
        delete document.documentElement.dataset.theme;
        delete document.documentElement.dataset.themeLuminance;
    });

    test('injects tokens.css idempotently, resolves theme fallback chain, and supports codeBlock + wide confirmDialog', async () => {
        document.documentElement.dataset.themeLuminance = 'light';

        const link1 = ensureDialogStyles(document);
        const link2 = ensureDialogStyles(document);
        expect(link1).not.toBeNull();
        expect(link1).toBe(link2);
        expect(document.head.querySelectorAll('#luker-lens-shared-tokens-css')).toHaveLength(1);

        const confirmPromise = confirmDialog({
            title: 'Preview before sending',
            lines: ['Question: Hello'],
            codeBlock: '{\n  "chat": "Alice"\n}',
            wide: true,
        });

        const backdrop = document.body.querySelector(':scope > .lw-dialog-backdrop');
        expect(backdrop).not.toBeNull();
        // Resolved from documentElement.dataset.themeLuminance
        expect(backdrop.dataset.theme).toBe('light');

        const dialog = backdrop.querySelector('.lw-dialog');
        expect(dialog.classList.contains('is-wide')).toBe(true);
        const codeEl = dialog.querySelector('pre.lw-confirm-code');
        expect(codeEl).not.toBeNull();
        expect(codeEl.textContent).toContain('"chat": "Alice"');

        backdrop.querySelector('.lw-btn.is-primary').click();
        await expect(confirmPromise).resolves.toBe(true);
    });

    test('promptDialog handles confirm, empty string, Cancel/Esc/backdrop -> null, IME composition guard, drag-out guard, required validation, and focus return', async () => {
        const triggerBtn = document.createElement('button');
        triggerBtn.textContent = 'Open Prompt';
        document.body.appendChild(triggerBtn);
        triggerBtn.focus();
        const focusSpy = jest.spyOn(triggerBtn, 'focus');

        // 1. Compact UI: omits .lw-confirm-text when message/lines are empty; IME Enter does NOT submit; drag-out does NOT close
        const p1 = promptDialog({
            title: 'Close note',
            placeholder: 'Closure reason (optional)',
            defaultValue: '  initial reason  ',
            okLabel: 'Close',
            cancelLabel: 'Cancel',
        });

        const backdrop = document.body.querySelector('.lw-dialog-backdrop');
        expect(backdrop.querySelector('.lw-confirm-text')).toBeNull();
        const input = backdrop.querySelector('input.lw-prompt-input');
        expect(input).not.toBeNull();
        expect(input.value).toBe('  initial reason  ');

        await new Promise(resolve => requestAnimationFrame(resolve));
        expect(document.activeElement).toBe(input);

        // IME composing Enter (isComposing: true and keyCode: 229) must NOT submit
        const imeEvent1 = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
        input.dispatchEvent(imeEvent1);
        expect(document.body.querySelector('.lw-dialog-backdrop')).not.toBeNull();

        const imeEvent2 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(imeEvent2, 'keyCode', { value: 229 });
        input.dispatchEvent(imeEvent2);
        expect(document.body.querySelector('.lw-dialog-backdrop')).not.toBeNull();

        // Dragging selection from inside input out onto backdrop must NOT close dialog
        input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(document.body.querySelector('.lw-dialog-backdrop')).not.toBeNull();

        // Plain Enter submits trimmed value and restores focus to triggerBtn
        focusSpy.mockClear();
        input.value = '  resolved in chapter 3  ';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await expect(p1).resolves.toBe('resolved in chapter 3');
        expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

        // 2. Empty input + click Confirm -> resolves "" (NOT null)
        const pEmpty = promptDialog({ title: 'Optional reason' });
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        await expect(pEmpty).resolves.toBe('');

        // 3. Cancel button, Escape key, and genuine backdrop click -> strictly resolve null
        const pCancel = promptDialog({ title: 'Cancel test' });
        document.body.querySelector('.lw-dialog .lw-btn.is-ghost').click();
        await expect(pCancel).resolves.toBeNull();

        const pEsc = promptDialog({ title: 'Esc test' });
        document.body.querySelector('input.lw-prompt-input')
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await expect(pEsc).resolves.toBeNull();

        const pBackdrop = promptDialog({ title: 'Backdrop test' });
        const bd = document.body.querySelector('.lw-dialog-backdrop');
        bd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        bd.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await expect(pBackdrop).resolves.toBeNull();

        // 4. required: true marks aria-invalid on blank submit, clears on input, and multiline Ctrl+Enter submits
        const pReq = promptDialog({ title: 'Required multiline', multiline: true, required: true });
        const textarea = document.body.querySelector('textarea.lw-prompt-textarea');
        expect(textarea).not.toBeNull();
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        expect(textarea.getAttribute('aria-invalid')).toBe('true');

        textarea.value = 'Line A\nLine B';
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        expect(textarea.hasAttribute('aria-invalid')).toBe(false);
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
        await expect(pReq).resolves.toBe('Line A\nLine B');
    });
});

describe('orchestrator notes-panel cancel-safe close & confirm delete', () => {
    let origPrompt;
    let origConfirm;

    beforeEach(() => {
        resetNotesFloorStateInstanceForTesting();
        __resetNotesChangeListenersForTesting();
        document.body.innerHTML = '';
        origPrompt = window.prompt;
        origConfirm = window.confirm;
        window.prompt = jest.fn(() => { throw new Error('window.prompt must not be called'); });
        window.confirm = jest.fn(() => { throw new Error('window.confirm must not be called'); });
    });

    afterEach(() => {
        window.prompt = origPrompt;
        window.confirm = origConfirm;
        document.body.innerHTML = '';
    });

    test('clicking Cancel or pressing Esc on Close Note dialog keeps note open; Confirm closes with optional or typed reason; Delete honors Cancel/Confirm', async () => {
        const fakeFloorFactory = makeFakeCreateFloorState();
        const ctx = { createFloorState: fakeFloorFactory };
        const host = document.createElement('div');
        document.body.appendChild(host);

        await mountNotesPanel(host, ctx);
        await flushUi();

        // Seed two open notes via the real floor-state adapter
        const seedCtx = Object.create(ctx);
        const { attachNotesFloorState } = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js');
        await attachNotesFloorState(seedCtx);
        const fs = seedCtx.__floorStateForNotes;

        const n1 = await fs.appendForFloor(0, 'Investigate northern tower');
        const n2 = await fs.appendForFloor(1, 'Return borrowed signet ring');
        await flushUi();
        fakeFloorFactory.resetUpdateCalls();

        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);

        // 1. Click Close on first note -> click Cancel in promptDialog -> note MUST stay open with zero writes!
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        const dlg = document.body.querySelector('.lw-dialog');
        expect(dlg).not.toBeNull();
        dlg.querySelector('.lw-btn.is-ghost').click();
        await flushUi();

        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect((await fs.listAcrossFloors()).find(e => e.id === n1.id)?.status).toBe('open');

        // 2. Click Close on first note -> press Escape -> note MUST still stay open with zero writes!
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        document.body.querySelector('input.lw-prompt-input')
            .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await flushUi();

        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect((await fs.listAcrossFloors()).find(e => e.id === n1.id)?.status).toBe('open');

        // 3. Click Close on first note -> leave empty and click Confirm -> closes with ""
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        await flushUi();

        const afterClose1 = (await fs.listAcrossFloors()).find(e => e.id === n1.id);
        expect(afterClose1).toMatchObject({ id: n1.id, status: 'closed' });
        expect(afterClose1.closure_reason).toBeUndefined();
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(1);

        // 4. Click Close on second note -> type closure reason and press Enter -> closes with trimmed reason
        host.querySelector(`.luker-notes-row[data-id="${n2.id}"] [data-action="close"]`).click();
        await flushUi();
        const reasonInput = document.body.querySelector('input.lw-prompt-input');
        reasonInput.value = '  Returned at banquet  ';
        reasonInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await flushUi();

        const afterClose2 = (await fs.listAcrossFloors()).find(e => e.id === n2.id);
        expect(afterClose2).toMatchObject({ id: n2.id, status: 'closed', closure_reason: 'Returned at banquet' });
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(0);

        // Switch to Closed tab -> both closed notes and second note's closure_reason are rendered
        host.querySelector('.luker-notes-tab[data-tab="closed"]').click();
        await flushUi();
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);
        expect(host.querySelector(`.luker-notes-row[data-id="${n2.id}"] .luker-notes-row__reason`).textContent)
            .toBe('Returned at banquet');

        // 5. Click Delete -> Cancel keeps note with zero writes; Confirm deletes note permanently
        fakeFloorFactory.resetUpdateCalls();
        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-ghost').click();
        await flushUi();
        expect(fakeFloorFactory.getUpdateCalls()).toBe(0);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(2);

        host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`).click();
        await flushUi();
        document.body.querySelector('.lw-dialog .lw-btn.is-danger').click();
        await flushUi();
        expect((await fs.listAcrossFloors()).map(e => e.id)).toEqual([n2.id]);
        expect(host.querySelectorAll('.luker-notes-row')).toHaveLength(1);
        expect(window.prompt).not.toHaveBeenCalled();
        expect(window.confirm).not.toHaveBeenCalled();
    });

    test('blocks rapid double-click re-entrancy on Close/Delete and restores focus to active tab when row unmounts', async () => {
        const fakeFloorFactory = makeFakeCreateFloorState();
        const ctx = { createFloorState: fakeFloorFactory };
        const host = document.createElement('div');
        document.body.appendChild(host);

        await mountNotesPanel(host, ctx);
        await flushUi();

        const seedCtx = Object.create(ctx);
        const { attachNotesFloorState } = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js');
        await attachNotesFloorState(seedCtx);
        const fs = seedCtx.__floorStateForNotes;
        const n1 = await fs.appendForFloor(0, 'Double-click guard note');
        await flushUi();

        const closeBtn = host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="close"]`);
        closeBtn.focus();
        // Rapid double-click before first dialog settles -> only 1 backdrop is mounted!
        closeBtn.click();
        closeBtn.click();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(1);

        // Confirm close -> row unmounts during rerender, focus falls back smoothly to active tab button instead of document.body
        document.body.querySelector('.lw-dialog .lw-btn.is-primary').click();
        await flushUi();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(0);
        expect(document.activeElement).toBe(host.querySelector('.luker-notes-tab.is-active'));

        // Switch to Closed tab and rapid double-click Delete -> still strictly 1 backdrop!
        host.querySelector('.luker-notes-tab[data-tab="closed"]').click();
        await flushUi();
        const delBtn = host.querySelector(`.luker-notes-row[data-id="${n1.id}"] [data-action="delete"]`);
        delBtn.click();
        delBtn.click();
        expect(document.body.querySelectorAll('.lw-dialog-backdrop')).toHaveLength(1);
        document.body.querySelector('.lw-dialog .lw-btn.is-ghost').click();
        await flushUi();
    });

    test('isolates Escape, cancel, close & Tab Focus Trap inside outer <dialog class="popup">, focuses Cancel on danger:true, and parses (null, options)', async () => {
        // 1. (null, options) and (undefined, options) preserve options cleanly
        const pNull = confirmDialog(null, { title: 'Null Host Title', message: 'Null Host Body', danger: true });
        const nullBackdrop = document.body.querySelector('.lw-dialog-backdrop');
        expect(nullBackdrop.querySelector('.lw-dialog-title').textContent).toBe('Null Host Title');
        expect(nullBackdrop.querySelector('.lw-confirm-text').textContent).toContain('Null Host Body');
        await new Promise(resolve => requestAnimationFrame(resolve));
        // danger: true focuses Cancel button by default to prevent accidental Enter deletion
        const cancelBtn = nullBackdrop.querySelector('.lw-btn.is-ghost');
        const dangerBtn = nullBackdrop.querySelector('.lw-btn.is-danger');
        expect(document.activeElement).toBe(cancelBtn);

        // Focus trap cycles between cancelBtn and dangerBtn on Tab / Shift+Tab
        dangerBtn.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(cancelBtn);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(dangerBtn);

        cancelBtn.click();
        await expect(pNull).resolves.toBe(false);

        // 2. Async onOk busy guard blocks Cancel / Escape / backdrop dismissal while onOk is running
        let finishOk = null;
        const onCancelSpy = jest.fn();
        const pBusy = confirmDialog(undefined, {
            title: 'Busy Guard',
            onOk: () => new Promise((resolve) => { finishOk = resolve; }),
            onCancel: onCancelSpy,
        });
        const busyBd = document.body.querySelector('.lw-dialog-backdrop');
        busyBd.querySelector('.lw-btn.is-primary').click();
        await Promise.resolve();
        // Attempt Escape and Cancel while busy -> ignored!
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        busyBd.querySelector('.lw-btn.is-ghost').click();
        expect(document.body.querySelector('.lw-dialog-backdrop')).not.toBeNull();
        expect(onCancelSpy).not.toHaveBeenCalled();
        finishOk(true);
        await expect(pBusy).resolves.toBe(true);

        // 3. Nested inside native <dialog class="popup">: Escape & cancel dismiss ONLY inner modal, outer close settles Promise
        const outerPopup = document.createElement('dialog');
        outerPopup.className = 'popup';
        outerPopup.setAttribute('open', '');
        const outerBtn = document.createElement('button');
        outerBtn.textContent = 'Outer Close';
        outerPopup.appendChild(outerBtn);
        document.body.appendChild(outerPopup);

        let outerCancelled = false;
        outerPopup.addEventListener('cancel', () => { outerCancelled = true; });

        // 3a. Escape even when focus temporarily drifted to outerBtn closes ONLY inner confirmDialog
        const pNestedEsc = confirmDialog(outerPopup, { title: 'Inner Confirm', danger: true });
        outerBtn.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await expect(pNestedEsc).resolves.toBe(false);
        expect(outerCancelled).toBe(false);
        expect(outerPopup.hasAttribute('open')).toBe(true);

        // 3b. Native cancel event on outerPopup (e.g. mobile Android Back / CloseWatcher) is intercepted in capture phase
        const pNestedCancel = confirmDialog(outerPopup, { title: 'Inner Cancel Intercept', danger: true });
        outerPopup.dispatchEvent(new Event('cancel', { cancelable: true }));
        await expect(pNestedCancel).resolves.toBe(false);
        expect(outerCancelled).toBe(false);
        expect(outerPopup.hasAttribute('open')).toBe(true);

        // 3c. Programmatic outerPopup close settles inner promptDialog with null instead of hanging forever
        const pNestedForceClose = promptDialog(outerPopup, { title: 'Inner Prompt' });
        outerPopup.removeAttribute('open');
        outerPopup.dispatchEvent(new Event('close'));
        await expect(pNestedForceClose).resolves.toBeNull();
    });
});
