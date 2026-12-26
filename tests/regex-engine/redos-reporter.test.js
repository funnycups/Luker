/**
 * State machine for the regex slow-script (ReDoS) reporter.
 *
 * Contract:
 *   - A single execution at or above the hard threshold auto-pauses the script
 *     and surfaces the popup once.
 *   - A script that carries the persisted `allowSlow` flag is never auto-paused
 *     and never re-prompts, even after `resetRegexScriptState` drops the session
 *     cache.
 *   - Clicking "Allow anyway" unpauses the script and dispatches the persist
 *     event so the regex extension can store the decision on the script itself
 *     and re-render the chat.
 *
 * @jest-environment jsdom
 */

import { describe, test, expect, beforeEach, beforeAll, jest } from '@jest/globals';

const POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 };

let nextPopupResult = POPUP_RESULT.CUSTOM1;
const callGenericPopup = jest.fn(async () => nextPopupResult);

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup,
    POPUP_RESULT,
    POPUP_TYPE: { TEXT: 2 },
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, part, i) => acc + part + (i < values.length ? String(values[i]) : ''), ''),
}));

let reporter;

beforeAll(async () => {
    reporter = await import('../../public/scripts/extensions/regex/redos-reporter.js');
});

const HARD = 500;

async function flushAsync() {
    for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

beforeEach(() => {
    callGenericPopup.mockClear();
    nextPopupResult = POPUP_RESULT.CUSTOM1;
    reporter.resetAllRegexScriptState();
});

describe('regex slow-script reporter', () => {
    test('pauses a slow script and shows the popup once', async () => {
        const script = { id: 'slow-once', scriptName: 'Slow once', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('slow-once')).toBe(true);
        await flushAsync();
        expect(callGenericPopup).toHaveBeenCalledTimes(1);
    });

    test('does not pause a script that carries the persisted allowSlow flag', async () => {
        const script = { id: 'allowed-flag', scriptName: 'Allowed', findRegex: '/a+/', allowSlow: true };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('allowed-flag')).toBe(false);
        await flushAsync();
        expect(callGenericPopup).not.toHaveBeenCalled();
    });

    test('clicking "Allow anyway" unpauses and dispatches the persist event', async () => {
        const received = [];
        const onAllow = event => received.push(event.detail);
        window.addEventListener(reporter.REGEX_ALLOW_SLOW_SCRIPT_EVENT, onAllow);
        try {
            const script = { id: 'allow-click', scriptName: 'Allow click', findRegex: '/a+/' };
            reporter.recordRegexExecution(script, HARD + 100);
            expect(reporter.isRegexScriptPaused('allow-click')).toBe(true);
            await flushAsync();
            expect(reporter.isRegexScriptPaused('allow-click')).toBe(false);
            expect(received).toEqual([{ id: 'allow-click' }]);
        } finally {
            window.removeEventListener(reporter.REGEX_ALLOW_SLOW_SCRIPT_EVENT, onAllow);
        }
    });

    test('a script allowed in-session is not paused or re-prompted', async () => {
        const script = { id: 'allow-repeat', scriptName: 'Allow repeat', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        expect(callGenericPopup).toHaveBeenCalledTimes(1);
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        expect(reporter.isRegexScriptPaused('allow-repeat')).toBe(false);
        expect(callGenericPopup).toHaveBeenCalledTimes(1);
    });

    test('resetRegexScriptState drops the session cache but the persisted flag still suppresses re-pause', async () => {
        const script = { id: 'reset-flag', scriptName: 'Reset flag', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        await flushAsync();
        reporter.resetRegexScriptState('reset-flag');
        const persisted = { id: 'reset-flag', scriptName: 'Reset flag', findRegex: '/a+/', allowSlow: true };
        reporter.recordRegexExecution(persisted, HARD + 100);
        expect(reporter.isRegexScriptPaused('reset-flag')).toBe(false);
        await flushAsync();
        expect(callGenericPopup).toHaveBeenCalledTimes(1);
    });

    test('resetAllRegexScriptState releases paused scripts and drops their stats', async () => {
        const script = { id: 'reset-all', scriptName: 'Reset all', findRegex: '/a+/' };
        reporter.recordRegexExecution(script, HARD + 100);
        expect(reporter.isRegexScriptPaused('reset-all')).toBe(true);
        expect(reporter.getRegexScriptStats('reset-all')).toBeTruthy();

        reporter.resetAllRegexScriptState();

        expect(reporter.isRegexScriptPaused('reset-all')).toBe(false);
        expect(reporter.getRegexScriptStats('reset-all')).toBeUndefined();
    });

    test('retains full untruncated trigger sample only when elapsed meets REGEX_HARD_THRESHOLD_MS', () => {
        const script = { id: 'sample-capture', scriptName: 'Sample', findRegex: '/[\\s\\S]*x/' };
        reporter.recordRegexExecution(script, HARD - 10, 'below threshold sample should not be retained');
        expect(reporter.getRegexScriptStats('sample-capture')?.lastSample).toBe('');

        const longInput = 'HEAD_MARKER_' + 'a'.repeat(5000) + '_TAIL_MARKER';
        reporter.recordRegexExecution(script, HARD + 10, longInput);
        const saved = reporter.getRegexScriptStats('sample-capture')?.lastSample || '';
        expect(saved).toBe(longInput);
    });

    test('renders inline error and restores Edit button when no AI fixer listener handles the event', async () => {
        let resolvePopup;
        callGenericPopup.mockImplementationOnce(() => new Promise(resolve => {
            resolvePopup = resolve;
        }));
        const script = { id: 'ai-unhandled', scriptName: 'Unhandled', findRegex: '/(a+)+$/' };
        reporter.recordRegexExecution(script, HARD + 50, 'aaaaaaaa!');
        await flushAsync();

        const [container, , , popupOptions] = callGenericPopup.mock.calls[0];
        const mockDlg = document.createElement('dialog');
        const mockControls = document.createElement('div');
        const mockEditBtn = document.createElement('div');
        mockEditBtn.setAttribute('data-result', String(POPUP_RESULT.CUSTOM2));
        mockControls.appendChild(mockEditBtn);
        popupOptions.onOpen({ dlg: mockDlg, buttonControls: mockControls, okButton: null });

        const aiButton = popupOptions.customButtons.find(btn => btn.classes?.includes('regex-redos-ai-trigger-btn'));
        aiButton.action();

        const errorBox = container.querySelector('.regex-redos-ai-slot .regex-ai-fix__error');
        expect(errorBox).toBeTruthy();
        expect(errorBox.textContent).toContain('unavailable');
        expect(mockEditBtn.classList.contains('displayNone')).toBe(false);

        popupOptions.onClose();
        resolvePopup(POPUP_RESULT.AFFIRMATIVE);
        await flushAsync();
    });

    test('clicking AI Diagnose & Fix expands inline slot and dispatches REGEX_AI_FIX_SCRIPT_EVENT without closing popup', async () => {
        const received = [];
        const onAiFix = event => {
            event.detail.markHandled?.();
            received.push(event.detail);
        };
        window.addEventListener(reporter.REGEX_AI_FIX_SCRIPT_EVENT, onAiFix);
        try {
            nextPopupResult = POPUP_RESULT.AFFIRMATIVE;
            const script = { id: 'ai-inline', scriptName: 'Slow AI', findRegex: '/(a+)+$/' };
            reporter.recordRegexExecution(script, HARD + 80, 'aaaaaaaaaaaaaaaaaaaa!');
            await flushAsync();

            expect(callGenericPopup).toHaveBeenCalledTimes(1);
            const [container, , , popupOptions] = callGenericPopup.mock.calls[0];
            const aiButton = popupOptions.customButtons.find(btn => btn.classes?.includes('regex-redos-ai-trigger-btn'));
            expect(aiButton).toBeTruthy();
            expect(aiButton.result).toBeUndefined();

            // 模拟用户在原弹窗内点击「AI 诊断修复」按钮
            aiButton.action();

            expect(container.classList.contains('is-ai-expanded')).toBe(true);
            const slot = container.querySelector('.regex-redos-ai-slot');
            expect(slot).toBeTruthy();
            expect(slot.classList.contains('displayNone')).toBe(false);
            expect(received).toHaveLength(1);
            expect(received[0].id).toBe('ai-inline');
            expect(received[0].sample).toBe('aaaaaaaaaaaaaaaaaaaa!');
            expect(received[0].mountContainer).toBe(slot);
            expect(typeof received[0].getPopup).toBe('function');
        } finally {
            window.removeEventListener(reporter.REGEX_AI_FIX_SCRIPT_EVENT, onAiFix);
        }
    });

    test('re-applies expanded dialog classes and exposes popup via getPopup when AI button is clicked before onOpen finishes', async () => {
        const received = [];
        const onAiFix = event => {
            event.detail.markHandled?.();
            received.push(event.detail);
        };
        window.addEventListener(reporter.REGEX_AI_FIX_SCRIPT_EVENT, onAiFix);
        try {
            let resolvePopup;
            callGenericPopup.mockImplementationOnce(() => new Promise(resolve => {
                resolvePopup = resolve;
            }));

            const script = { id: 'ai-early-click', scriptName: 'Early Click', findRegex: '/(a+)+$/' };
            reporter.recordRegexExecution(script, HARD + 120, 'aaaaaaaaaaaa!');
            await flushAsync();

            expect(callGenericPopup).toHaveBeenCalledTimes(1);
            const [container, , , popupOptions] = callGenericPopup.mock.calls[0];
            const aiButton = popupOptions.customButtons.find(btn => btn.classes?.includes('regex-redos-ai-trigger-btn'));

            // 1. 入场动画尚未完成（onOpen 未回调，activePopup 仍为 null）时点击「AI 诊断修复」
            aiButton.action();
            expect(container.classList.contains('is-ai-expanded')).toBe(true);
            expect(received).toHaveLength(1);
            expect(received[0].popup).toBeNull();
            expect(received[0].getPopup()).toBeNull();

            const cleanupSpy = jest.fn();
            received[0].registerCleanup(cleanupSpy);

            // 2. 入场动画结束触发 onOpen(popup)，应自动补齐弹窗加宽、统一吸底栏、按钮隐藏、以及「知道了」降级为「关闭」
            const mockDlg = document.createElement('dialog');
            const mockControls = document.createElement('div');
            const mockTriggerBtn = document.createElement('button');
            mockTriggerBtn.className = 'regex-redos-ai-trigger-btn';
            const mockEditBtn = document.createElement('button');
            mockEditBtn.setAttribute('data-result', String(POPUP_RESULT.CUSTOM2));
            const mockAllowBtn = document.createElement('div');
            mockAllowBtn.setAttribute('data-result', String(POPUP_RESULT.CUSTOM1));
            const mockOkBtn = document.createElement('div');
            mockOkBtn.className = 'popup-button-ok menu_button menu_button_default';
            mockOkBtn.textContent = 'Got it';
            mockControls.appendChild(mockTriggerBtn);
            mockControls.appendChild(mockEditBtn);
            mockControls.appendChild(mockAllowBtn);
            mockControls.appendChild(mockOkBtn);
            const mockPopup = { dlg: mockDlg, buttonControls: mockControls, okButton: mockOkBtn, complete: jest.fn() };

            expect(received[0].footerContainer).toBeInstanceOf(HTMLElement);
            expect(received[0].footerContainer.classList.contains('regex-ai-fix__popup-footer-host')).toBe(true);

            popupOptions.onOpen(mockPopup);

            expect(mockDlg.classList.contains('regex-ai-fix-dialog--expanded')).toBe(true);
            expect(mockDlg.classList.contains('regex-ai-fix-dialog--unified-footer')).toBe(true);
            expect(mockTriggerBtn.classList.contains('displayNone')).toBe(true);
            expect(mockEditBtn.classList.contains('displayNone')).toBe(true);
            expect(mockAllowBtn.classList.contains('regex-ai-fix__allow-slow-btn')).toBe(true);
            expect(mockOkBtn.classList.contains('menu_button_default')).toBe(false);
            expect(mockOkBtn.classList.contains('regex-ai-fix__popup-close-btn')).toBe(true);
            expect(mockOkBtn.textContent).toBe('Close');
            expect(mockOkBtn.dataset.i18n).toBe('Close');
            expect(mockControls.firstElementChild).toBe(received[0].footerContainer);
            expect(received[0].getPopup()).toBe(mockPopup);

            // 3. 弹窗关闭时触发清理、移除吸底挂载容器并清空 activePopup 引用
            popupOptions.onClose();
            expect(cleanupSpy).toHaveBeenCalledTimes(1);
            expect(received[0].footerContainer.parentElement).toBeNull();
            expect(received[0].getPopup()).toBeNull();

            resolvePopup(POPUP_RESULT.AFFIRMATIVE);
            await flushAsync();
        } finally {
            window.removeEventListener(reporter.REGEX_AI_FIX_SCRIPT_EVENT, onAiFix);
        }
    });

    test('getAllRegexScriptStats returns cloned summary entries without raw lastSample text', () => {
        const script = { id: 'stats-1', scriptName: 'Heavy', findRegex: '/(a+)+/', allowSlow: true };
        reporter.recordRegexExecution(script, HARD + 12, 'very long raw chat text');
        const all = reporter.getAllRegexScriptStats();
        expect(all).toEqual([
            {
                id: 'stats-1',
                name: 'Heavy',
                hits: 1,
                totalMs: HARD + 12,
                peakMs: HARD + 12,
                pattern: '/(a+)+/',
            },
        ]);
        expect('lastSample' in all[0]).toBe(false);
        all[0].hits = 999;
        expect(reporter.getRegexScriptStats('stats-1')?.hits).toBe(1);
    });
});
