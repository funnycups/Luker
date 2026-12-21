/**
 * @jest-environment jsdom
 */

import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';

let AutoComplete;
let AUTOCOMPLETE_SELECT_KEY;

beforeAll(async () => {
    jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
        power_user: {
            stscript: {
                matching: 'fuzzy',
                autocomplete: {
                    autoHide: false,
                    select: 3,
                    state: 2,
                    showInAllMacroFields: true,
                    width: { left: 0, right: 0 },
                },
            },
        },
    }));
    jest.unstable_mockModule('../public/scripts/utils.js', () => ({
        cancelDebounce: jest.fn(),
        debounce: (fn) => fn,
        escapeRegex: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    }));

    const mod = await import('../public/scripts/autocomplete/AutoComplete.js');
    AutoComplete = mod.AutoComplete;
    AUTOCOMPLETE_SELECT_KEY = mod.AUTOCOMPLETE_SELECT_KEY;
});

afterEach(() => {
    document.body.innerHTML = '';
});

function createActiveAutoComplete(textarea, { isFloating = true } = {}) {
    const ac = new AutoComplete(
        textarea,
        () => true,
        async () => null,
        isFloating,
    );
    const li = document.createElement('li');
    li.appendChild(document.createElement('span'));
    const item = {
        name: 'alpha',
        value: 'alpha',
        replacer: 'alpha',
        isSelectable: true,
        dom: li,
    };
    ac.result = [item];
    ac.selectedItem = item;
    ac.isActive = true;
    ac.isReplaceable = true;
    ac.name = 'a';
    ac.text = textarea.value;
    ac.parserResult = { start: 0, name: 'a' };
    document.body.append(ac.domWrap, ac.detailsWrap);
    return ac;
}

describe('AutoComplete IME protection and lifecycle cleanup', () => {
    test('ignores keydown events while IME is composing (isComposing or keyCode 229)', async () => {
        const textarea = document.createElement('textarea');
        textarea.value = 'a';
        document.body.appendChild(textarea);

        const ac = createActiveAutoComplete(textarea);
        expect(AUTOCOMPLETE_SELECT_KEY.ENTER).toBe(2);
        const selectSpy = jest.spyOn(ac, 'select').mockImplementation(async () => {});
        const hideSpy = jest.spyOn(ac, 'hide');

        const composingEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        await ac.handleKeyDown(composingEnter);
        expect(composingEnter.defaultPrevented).toBe(false);
        expect(selectSpy).not.toHaveBeenCalled();

        const keyCode229Esc = new KeyboardEvent('keydown', {
            key: 'Escape',
            keyCode: 229,
            bubbles: true,
            cancelable: true,
        });
        await ac.handleKeyDown(keyCode229Esc);
        expect(keyCode229Esc.defaultPrevented).toBe(false);
        expect(hideSpy).not.toHaveBeenCalled();
        expect(ac.isActive).toBe(true);

        ac.destroy();
    });

    test('destroy() is idempotent and removes window resize listener, _cursorClone, domWrap, and detailsWrap', () => {
        const textarea = document.createElement('textarea');
        document.body.appendChild(textarea);

        const removeSpy = jest.spyOn(window, 'removeEventListener');
        const ac = createActiveAutoComplete(textarea);
        ac.getCursorPosition();
        const cursorClone = ac._cursorClone;
        expect(cursorClone).not.toBeNull();
        expect(cursorClone.isConnected).toBe(true);
        const resizeHandler = ac._onWindowResize;
        expect(typeof resizeHandler).toBe('function');

        ac.destroy();
        expect(ac._destroyed).toBe(true);
        expect(ac.isActive).toBe(false);
        expect(ac._cursorClone).toBeNull();
        expect(cursorClone.isConnected).toBe(false);
        expect(ac.domWrap.isConnected).toBe(false);
        expect(ac.detailsWrap.isConnected).toBe(false);
        expect(removeSpy).toHaveBeenCalledWith('resize', resizeHandler);

        // Second destroy call is a safe no-op
        expect(() => ac.destroy()).not.toThrow();
        removeSpy.mockRestore();
    });

    test('auto-destroys when host <dialog> fires close event', () => {
        const dlg = document.createElement('dialog');
        const textarea = document.createElement('textarea');
        dlg.appendChild(textarea);
        document.body.appendChild(dlg);

        const ac = createActiveAutoComplete(textarea);
        ac.getCursorPosition();
        const cursorClone = ac._cursorClone;

        dlg.dispatchEvent(new Event('close'));
        expect(ac._destroyed).toBe(true);
        expect(cursorClone.isConnected).toBe(false);
        expect(ac.domWrap.isConnected).toBe(false);
    });

    test('auto-destroys when ancestor container removes textarea from document', async () => {
        const container = document.createElement('div');
        const textarea = document.createElement('textarea');
        container.appendChild(textarea);
        document.body.appendChild(container);

        const ac = createActiveAutoComplete(textarea);
        ac.getCursorPosition();
        const cursorClone = ac._cursorClone;

        container.remove();
        await Promise.resolve();

        expect(ac._destroyed).toBe(true);
        expect(cursorClone.isConnected).toBe(false);
        expect(ac.domWrap.isConnected).toBe(false);
    });

    test('auto-destroys on window resize when textarea is detached', () => {
        const textarea = document.createElement('textarea');
        // Created detached so MutationObserver does not fire before resize
        const ac = createActiveAutoComplete(textarea);
        expect(ac._destroyed).toBe(false);

        window.dispatchEvent(new Event('resize'));
        expect(ac._destroyed).toBe(true);
        expect(ac.domWrap.isConnected).toBe(false);
    });
});
