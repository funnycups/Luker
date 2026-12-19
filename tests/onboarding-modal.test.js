/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    ensureOnboardingModalStyles,
    showActionOnboardingModal,
    showChoiceOnboardingModal,
} from '../public/scripts/lens-shared/onboarding-modal.js';

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete document.documentElement.dataset.theme;
    localStorage.clear();
});

describe('ensureOnboardingModalStyles', () => {
    test('loads onboarding-modal stylesheet once per document', () => {
        const first = ensureOnboardingModalStyles(document);
        const second = ensureOnboardingModalStyles(document);
        expect(first).toHaveLength(1);
        expect(second).toHaveLength(1);
        expect(document.head.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(1);
        expect(document.getElementById('luker-lens-shared-onboarding-modal-css')).not.toBeNull();
    });
});

describe('showChoiceOnboardingModal', () => {
    const OPTIONS = [
        { value: 'alpha', title: 'Alpha', description: 'First choice.' },
        { value: 'beta', title: 'Beta', description: 'Second choice.', recommended: true },
        { value: 'gamma', title: 'Gamma', description: 'Third choice.' },
    ];

    test('pre-selects initialValue, supports keyboard navigation, and notifies onOptionSelected synchronously', async () => {
        const selectedEvents = [];
        const onConfirm = jest.fn(async () => {});

        const modalPromise = showChoiceOnboardingModal({
            title: 'Choose Mode',
            intro: 'Pick one option.',
            iconName: 'bell',
            options: OPTIONS,
            initialValue: 'beta',
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onOptionSelected: (value) => { selectedEvents.push(value); },
            onConfirm,
        });

        const dialog = document.querySelector('dialog.popup.popup--flush.lw-onb-dialog');
        expect(dialog).not.toBeNull();

        const radios = Array.from(dialog.querySelectorAll('[role="radio"]'));
        expect(radios).toHaveLength(3);
        expect(radios[1].getAttribute('aria-checked')).toBe('true');
        expect(radios[1].textContent).toContain('Recommended');

        // ArrowDown -> gamma
        radios[1].focus();
        radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        expect(radios[2].getAttribute('aria-checked')).toBe('true');
        expect(document.activeElement).toBe(radios[2]);

        // ArrowUp -> beta
        radios[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        expect(radios[1].getAttribute('aria-checked')).toBe('true');

        // Home -> alpha, End -> gamma
        radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
        expect(radios[0].getAttribute('aria-checked')).toBe('true');
        radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
        expect(radios[2].getAttribute('aria-checked')).toBe('true');

        // Direct click -> alpha
        /** @type {HTMLButtonElement} */ (radios[0]).click();
        expect(radios[0].getAttribute('aria-checked')).toBe('true');
        expect(selectedEvents).toEqual(['gamma', 'beta', 'alpha', 'gamma', 'alpha']);

        const confirmBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));
        confirmBtn.click();
        await expect(modalPromise).resolves.toBe('confirmed');
        expect(onConfirm).toHaveBeenCalledWith('alpha');
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).toBeNull();
    });

    test('runs onBeforeConfirmSync synchronously inside the Confirm click stack before microtasks yield', async () => {
        const order = [];
        const syncToken = { started: true };
        const onConfirm = jest.fn(async (value, ctx) => {
            order.push(`confirm:${value}:${ctx === syncToken}`);
        });

        const modalPromise = showChoiceOnboardingModal({
            title: 'Keep Alive',
            intro: 'Select mode.',
            iconName: 'smartphone',
            options: OPTIONS,
            initialValue: 'beta',
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onBeforeConfirmSync: (value) => {
                order.push(`sync:${value}`);
                return syncToken;
            },
            onConfirm,
        });

        const confirmBtn = /** @type {HTMLButtonElement} */ (document.querySelector('button.popup-btn.is-primary'));
        Promise.resolve().then(() => {
            order.push('microtask');
        });
        confirmBtn.click();
        order.push('after-click-sync');

        await expect(modalPromise).resolves.toBe('confirmed');
        expect(order[0]).toBe('sync:beta');
        expect(order[1]).toBe('confirm:beta:true');
        expect(order[2]).toBe('after-click-sync');
        expect(order[3]).toBe('microtask');
        expect(onConfirm).toHaveBeenCalledWith('beta', syncToken);
    });

    test('locks controls while confirming and renders inline danger callout on failure', async () => {
        let rejectConfirm;
        const onConfirm = jest.fn(() => new Promise((_resolve, reject) => {
            rejectConfirm = reject;
        }));

        const modalPromise = showChoiceOnboardingModal({
            title: 'Save Setting',
            intro: 'Choose one.',
            options: OPTIONS,
            initialValue: 'alpha',
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            errorTitle: 'Could not save setting.',
            onConfirm,
        });

        const confirmBtn = /** @type {HTMLButtonElement} */ (document.querySelector('button.popup-btn.is-primary'));
        const laterBtn = /** @type {HTMLButtonElement} */ (document.querySelector('button.popup-btn.is-ghost'));
        confirmBtn.click();

        expect(confirmBtn.disabled).toBe(true);
        expect(laterBtn.disabled).toBe(true);

        // Escape and backdrop click are ignored while busy
        const dlg = document.querySelector('dialog.popup.lw-onb-dialog');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        dlg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        dlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).not.toBeNull();

        rejectConfirm(new Error('Network timeout'));
        await flushMicrotasks();

        const callout = document.querySelector('.lw-onb-callout.is-danger');
        expect(callout).not.toBeNull();
        expect(callout.textContent).toContain('Could not save setting.');
        expect(callout.textContent).toContain('Network timeout');
        expect(confirmBtn.disabled).toBe(false);
        expect(laterBtn.disabled).toBe(false);

        laterBtn.click();
        await expect(modalPromise).resolves.toBe('dismissed');
    });

    test('dismisses via later button, close button, Escape, and backdrop while restoring prior focus', async () => {
        const trigger = document.createElement('button');
        trigger.textContent = 'Trigger';
        document.body.appendChild(trigger);
        trigger.focus();

        const onDismiss = jest.fn();
        const p1 = showChoiceOnboardingModal({
            title: 'Choice',
            intro: 'Intro',
            options: OPTIONS,
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onDismiss,
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('button.popup-btn.is-ghost')).click();
        await expect(p1).resolves.toBe('dismissed');
        expect(document.activeElement).toBe(trigger);

        const p2 = showChoiceOnboardingModal({
            title: 'Choice',
            intro: 'Intro',
            options: OPTIONS,
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onDismiss,
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('.popup-head .popup-ibtn')).click();
        await expect(p2).resolves.toBe('dismissed');

        const p3 = showChoiceOnboardingModal({
            title: 'Choice',
            intro: 'Intro',
            options: OPTIONS,
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onDismiss,
        });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await expect(p3).resolves.toBe('dismissed');

        const p4 = showChoiceOnboardingModal({
            title: 'Choice',
            intro: 'Intro',
            options: OPTIONS,
            confirmLabel: 'Confirm',
            laterLabel: 'Decide later',
            onDismiss,
        });
        const dlg4 = document.querySelector('dialog.popup.lw-onb-dialog');
        dlg4.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        dlg4.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await expect(p4).resolves.toBe('dismissed');

        expect(onDismiss).toHaveBeenCalledTimes(4);
    });
});

describe('showActionOnboardingModal', () => {
    test('renders primary and secondary actions, handles inline error, and resolves outcomes', async () => {
        let shouldFail = true;
        const onPrimary = jest.fn(async () => {
            if (shouldFail) {
                shouldFail = false;
                throw new Error('Permission blocked');
            }
        });
        const onSecondary = jest.fn();

        const p1 = showActionOnboardingModal({
            title: 'Allow Notifications',
            intro: 'Enable notifications on this device.',
            note: 'You can change this anytime in User Settings.',
            iconName: 'bell',
            primaryLabel: 'Allow notifications',
            secondaryLabel: 'Do not ask on this device',
            errorTitle: 'Permission required',
            onPrimary,
            onSecondary,
        });

        const dialog = document.querySelector('dialog.popup.lw-onb-dialog');
        expect(dialog).not.toBeNull();
        expect(dialog.textContent).toContain('You can change this anytime in User Settings.');

        const primaryBtn = /** @type {HTMLButtonElement} */ (dialog.querySelector('button.popup-btn.is-primary'));
        primaryBtn.click();
        await flushMicrotasks();

        expect(dialog.querySelector('.lw-onb-callout.is-danger')?.textContent).toContain('Permission blocked');
        expect(document.querySelector('dialog.popup.lw-onb-dialog')).not.toBeNull();

        primaryBtn.click();
        await expect(p1).resolves.toBe('primary');
        expect(onPrimary).toHaveBeenCalledTimes(2);
        expect(onSecondary).not.toHaveBeenCalled();

        const p2 = showActionOnboardingModal({
            title: 'Allow Notifications',
            intro: 'Enable notifications on this device.',
            primaryLabel: 'Allow notifications',
            secondaryLabel: 'Do not ask on this device',
            onSecondary,
        });
        /** @type {HTMLButtonElement} */ (document.querySelector('button.popup-btn.is-ghost')).click();
        await expect(p2).resolves.toBe('secondary');
        expect(onSecondary).toHaveBeenCalledTimes(1);

        const p3 = showActionOnboardingModal({
            title: 'Allow Notifications',
            intro: 'Enable notifications on this device.',
            primaryLabel: 'Allow notifications',
        });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await expect(p3).resolves.toBe('dismissed');
    });
});
