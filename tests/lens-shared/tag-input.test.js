/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    destroyLukerTagInput,
    enhanceLukerTagInput,
    ensureLukerTagInputStyles,
} from '../../public/scripts/lens-shared/tag-input.js';

function createRegexAwareTokenizer() {
    return (rawText) => {
        const tokens = [];
        let current = rawText;
        let insideRegex = false;
        let regexClosed = false;

        for (let i = 0; i < current.length; i++) {
            const char = current[i];
            if (char === '/' && (i === 0 || current[i - 1] !== '\\')) {
                if (!insideRegex) insideRegex = true;
                else if (!regexClosed) regexClosed = true;
            }
            if (char === ',') {
                if (insideRegex && !regexClosed) continue;
                const token = current.slice(0, i).trim();
                if (token) tokens.push(token);
                current = current.slice(i + 1);
                insideRegex = false;
                regexClosed = false;
                i = -1;
            }
        }
        return { tokens, remainder: current };
    };
}

function fireKey(target, key) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
}

function firePaste(target, text) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
        value: {
            getData: (type) => (type === 'text' || type === 'text/plain' ? text : ''),
        },
    });
    target.dispatchEvent(event);
    return event;
}

describe('lens-shared tag-input component', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-tag-input-native')) {
            destroyLukerTagInput(sel);
        }
        document.body.innerHTML = '';
    });

    test('ensureLukerTagInputStyles injects stylesheet idempotently using scripts/lens-shared/tag-input.css', () => {
        const link1 = ensureLukerTagInputStyles(document);
        const link2 = ensureLukerTagInputStyles(document);
        expect(link1).not.toBeNull();
        expect(link2).toBe(link1);
        expect(document.querySelectorAll('link[href*="lens-shared/tag-input.css"]')).toHaveLength(1);
    });

    test('preserves inner commas in regex tokens and syncs backing select multiple', () => {
        const select = document.createElement('select');
        select.multiple = true;
        select.setAttribute('placeholder', 'Keywords or Regexes');
        document.body.appendChild(select);

        const handle = enhanceLukerTagInput(select, {
            tokenize: createRegexAwareTokenizer(),
        });

        handle.input.value = '/foo{1,3}|bar/i, baz';
        handle.input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(handle.getValues()).toEqual(['/foo{1,3}|bar/i']);
        expect(handle.input.value).toBe('baz');

        fireKey(handle.input, 'Enter');
        expect(handle.getValues()).toEqual(['/foo{1,3}|bar/i', 'baz']);
        expect(handle.input.value).toBe('');

        const selectedTexts = Array.from(select.selectedOptions, (opt) => opt.textContent);
        expect(selectedTexts).toEqual(['/foo{1,3}|bar/i', 'baz']);

        const chips = Array.from(handle.el.querySelectorAll('.luker-tag-chip__label'), (el) => el.textContent);
        expect(chips).toEqual(['/foo{1,3}|bar/i', 'baz']);

        // Adjacent regex tokens after comma must not lose opening slash.
        handle.input.value = '/a{1,2}/i,/b{2,4}/g';
        fireKey(handle.input, 'Enter');
        expect(handle.getValues()).toEqual(['/foo{1,3}|bar/i', 'baz', '/a{1,2}/i', '/b{2,4}/g']);
    });

    test('commits on Enter, splits comma-separated paste into chips, and removes last chip on Backspace when empty', () => {
        const select = document.createElement('select');
        select.multiple = true;
        document.body.appendChild(select);

        const onAdd = jest.fn();
        const onRemove = jest.fn();
        const onChange = jest.fn();
        const nativeChange = jest.fn();
        select.addEventListener('change', nativeChange);

        const handle = enhanceLukerTagInput(select, {
            onAdd,
            onRemove,
            onChange,
        });

        // Empty state marks wrapper and select with `empty`.
        expect(handle.el.classList.contains('empty')).toBe(true);
        expect(select.classList.contains('empty')).toBe(true);

        handle.input.value = 'single';
        fireKey(handle.input, 'Enter');
        expect(handle.getValues()).toEqual(['single']);
        expect(onAdd).toHaveBeenLastCalledWith('single');
        expect(handle.el.classList.contains('empty')).toBe(false);
        expect(select.classList.contains('empty')).toBe(false);

        firePaste(handle.input, 'alpha, beta, gamma');
        expect(handle.getValues()).toEqual(['single', 'alpha', 'beta', 'gamma']);
        expect(handle.input.value).toBe('');

        // Non-empty input Backspace does not remove a chip.
        handle.input.value = 'x';
        fireKey(handle.input, 'Backspace');
        expect(handle.getValues()).toEqual(['single', 'alpha', 'beta', 'gamma']);
        expect(onRemove).not.toHaveBeenCalled();

        // Empty input Backspace removes last chip.
        handle.input.value = '';
        fireKey(handle.input, 'Backspace');
        expect(handle.getValues()).toEqual(['single', 'alpha', 'beta']);
        expect(onRemove).toHaveBeenCalledTimes(1);
        expect(onRemove).toHaveBeenCalledWith('gamma');
        expect(Array.from(select.selectedOptions, (opt) => opt.textContent)).toEqual(['single', 'alpha', 'beta']);
        expect(onChange).toHaveBeenCalled();
        expect(nativeChange).toHaveBeenCalled();
    });

    test('clicking an existing chip removes it, fires onRemove once, and populates focused input for editing', () => {
        const select = document.createElement('select');
        select.multiple = true;
        document.body.appendChild(select);

        const onRemove = jest.fn();
        const onChange = jest.fn();
        const handle = enhanceLukerTagInput(select, {
            getValueId: (text) => `hash:${text.toLowerCase()}`,
            onRemove,
            onChange,
        });

        handle.setValues(['Harbor', 'Watchtower'], { silent: true });
        expect(Array.from(select.selectedOptions, (opt) => opt.value)).toEqual(['hash:harbor', 'hash:watchtower']);
        expect(onRemove).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();

        const firstChip = handle.el.querySelector('.luker-tag-chip');
        firstChip.querySelector('.luker-tag-chip__label').click();

        expect(handle.getValues()).toEqual(['Watchtower']);
        expect(onRemove).toHaveBeenCalledTimes(1);
        expect(onRemove).toHaveBeenCalledWith('Harbor');
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(handle.input.value).toBe('Harbor');
        expect(document.activeElement).toBe(handle.input);

        // Clicking remove button deletes without populating input.
        handle.input.value = '';
        const removeBtn = handle.el.querySelector('.luker-tag-chip__remove');
        removeBtn.click();
        expect(handle.getValues()).toEqual([]);
        expect(handle.input.value).toBe('');
        expect(onRemove).toHaveBeenCalledTimes(2);
        expect(onRemove).toHaveBeenLastCalledWith('Watchtower');
        expect(handle.el.classList.contains('empty')).toBe(true);
    });

    test('supports autocomplete suggestion popover with ArrowDown/Enter selection, Escape close, and custom renderers', () => {
        const select = document.createElement('select');
        select.multiple = true;
        document.body.appendChild(select);

        const catalog = [
            { text: 'lantern', count: 5 },
            { text: 'laneway', count: 2 },
            { text: 'harbor', count: 9 },
        ];
        const getSuggestions = jest.fn((query) => {
            const q = query.trim().toLowerCase();
            return q ? catalog.filter((item) => item.text.toLowerCase().includes(q)) : catalog;
        });

        const handle = enhanceLukerTagInput(select, {
            getSuggestions,
            renderChip: (text) => {
                const span = document.createElement('span');
                span.className = 'custom-chip';
                span.textContent = `[${text}]`;
                return span;
            },
            renderSuggestion: (item) => {
                const row = document.createElement('span');
                row.className = 'custom-suggestion';
                row.textContent = `${item.text} (${item.count})`;
                return row;
            },
        });

        handle.setValues(['harbor'], { silent: true });
        expect(handle.el.querySelector('.custom-chip').textContent).toBe('[harbor]');

        handle.input.focus();
        handle.input.value = 'lan';
        handle.input.dispatchEvent(new Event('input', { bubbles: true }));

        expect(getSuggestions).toHaveBeenCalledWith('lan');
        expect(handle.el.classList.contains('is-open')).toBe(true);

        const options = Array.from(document.querySelectorAll('.luker-tag-suggestion'));
        expect(options.map((el) => el.textContent)).toEqual(['lantern (5)', 'laneway (2)']);

        // ArrowDown highlights first option, Enter selects it.
        fireKey(handle.input, 'ArrowDown');
        expect(options[0].dataset.active).toBe('true');

        fireKey(handle.input, 'Enter');
        expect(handle.getValues()).toEqual(['harbor', 'lantern']);
        expect(handle.input.value).toBe('');
        expect(handle.el.classList.contains('is-open')).toBe(false);
        expect(document.querySelector('.luker-tag-suggestions')).toBeNull();

        // Already-selected items are excluded from suggestions.
        handle.input.value = 'lan';
        handle.input.dispatchEvent(new Event('input', { bubbles: true }));
        const remaining = Array.from(document.querySelectorAll('.luker-tag-suggestion'));
        expect(remaining.map((el) => el.textContent)).toEqual(['laneway (2)']);

        // Escape closes popover without clearing input.
        fireKey(handle.input, 'Escape');
        expect(handle.el.classList.contains('is-open')).toBe(false);
        expect(handle.input.value).toBe('lan');

        // Tab closes popover without preventing default focus traversal.
        handle.input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(handle.el.classList.contains('is-open')).toBe(true);
        const tabEvent = fireKey(handle.input, 'Tab');
        expect(tabEvent.defaultPrevented).toBe(false);
        expect(handle.el.classList.contains('is-open')).toBe(false);
    });

    test('mirrors hidden, displayNone, and disabled state and restores select on destroy()', () => {
        const host = document.createElement('div');
        const select = document.createElement('select');
        select.multiple = true;
        select.setAttribute('tabindex', '2');
        host.appendChild(select);
        document.body.appendChild(host);

        const onAdd = jest.fn();
        const handle = enhanceLukerTagInput(select, { onAdd });

        // Re-enhancing is idempotent and does not double wrap.
        const second = enhanceLukerTagInput(select, { onAdd });
        expect(second).toBe(handle);
        expect(document.querySelectorAll('.luker-tag-input')).toHaveLength(1);

        select.disabled = true;
        select.hidden = true;
        select.classList.add('displayNone');
        handle.sync();

        expect(handle.el.hidden).toBe(true);
        expect(handle.el.classList.contains('displayNone')).toBe(true);
        expect(handle.el.classList.contains('is-disabled')).toBe(true);
        expect(handle.input.disabled).toBe(true);

        const inputRef = handle.input;
        handle.destroy();

        expect(host.querySelector('.luker-tag-input')).toBeNull();
        expect(select.parentElement).toBe(host);
        expect(select.classList.contains('luker-tag-input-native')).toBe(false);
        expect(select.getAttribute('tabindex')).toBe('2');
        expect(select.getAttribute('aria-hidden')).toBeNull();

        inputRef.value = 'ghost';
        fireKey(inputRef, 'Enter');
        expect(onAdd).not.toHaveBeenCalled();
    });

    test('ignores Enter and Backspace during IME composition (isComposing or keyCode 229)', () => {
        const select = document.createElement('select');
        select.multiple = true;
        document.body.appendChild(select);

        const onAdd = jest.fn();
        const onRemove = jest.fn();
        const handle = enhanceLukerTagInput(select, { onAdd, onRemove });
        handle.setValues(['existing'], { silent: true });

        // Enter with isComposing: true
        handle.input.value = 'nihao';
        const composingEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        handle.input.dispatchEvent(composingEnter);
        expect(composingEnter.defaultPrevented).toBe(false);
        expect(handle.getValues()).toEqual(['existing']);
        expect(handle.input.value).toBe('nihao');
        expect(onAdd).not.toHaveBeenCalled();

        // Enter with keyCode: 229
        const legacyEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            keyCode: 229,
            bubbles: true,
            cancelable: true,
        });
        handle.input.dispatchEvent(legacyEnter);
        expect(legacyEnter.defaultPrevented).toBe(false);
        expect(handle.getValues()).toEqual(['existing']);
        expect(handle.input.value).toBe('nihao');
        expect(onAdd).not.toHaveBeenCalled();

        // Backspace with isComposing: true on empty input
        handle.input.value = '';
        const composingBackspace = new KeyboardEvent('keydown', {
            key: 'Backspace',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        handle.input.dispatchEvent(composingBackspace);
        expect(composingBackspace.defaultPrevented).toBe(false);
        expect(handle.getValues()).toEqual(['existing']);
        expect(onRemove).not.toHaveBeenCalled();

        // Backspace with keyCode: 229 on empty input
        const legacyBackspace = new KeyboardEvent('keydown', {
            key: 'Backspace',
            keyCode: 229,
            bubbles: true,
            cancelable: true,
        });
        handle.input.dispatchEvent(legacyBackspace);
        expect(legacyBackspace.defaultPrevented).toBe(false);
        expect(handle.getValues()).toEqual(['existing']);
        expect(onRemove).not.toHaveBeenCalled();
    });
});
