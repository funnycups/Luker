/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { buildGroupedPresetModel } from '../../public/scripts/lens-shared/preset-selectors.js';
import { createBehaviorSummary, mountBehaviorSummary } from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    createGroupedPresetSelect,
    destroyGroupedPresetSelect,
    enhanceGroupedPresetSelect,
    isGroupedPresetSelectActive,
    syncGroupedPresetSelect,
} from '../../public/scripts/lens-shared/grouped-preset-select.js';

function makeSampleModel(selectedValue = '') {
    return buildGroupedPresetModel({
        pinned: [
            { value: '', label: 'Default (Built-in plugin-only)' },
            { value: 'luker:current-preset', label: 'Follow active main preset' },
        ],
        userItems: ['LoosePreset', 'MidPreset', 'DeepPreset', 'OtherGroupPreset'],
        groups: [
            { id: 'g-root', name: 'Fiction', parentId: null, presets: [] },
            { id: 'g-mid', name: 'Fantasy', parentId: 'g-root', presets: ['MidPreset'] },
            { id: 'g-leaf', name: 'Dark Fantasy', parentId: 'g-mid', presets: ['DeepPreset'] },
            { id: 'g-other', name: 'Coding', parentId: null, presets: ['OtherGroupPreset'] },
        ],
        selectedValue,
        preserveMissing: true,
    });
}

describe('lens-shared grouped-preset-select widget', () => {
    const origMatchMedia = window.matchMedia;

    beforeEach(() => {
        document.body.innerHTML = '';
        window.matchMedia = jest.fn(() => ({ matches: false }));
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-gpselect-native')) {
            destroyGroupedPresetSelect(sel);
        }
        document.body.innerHTML = '';
        window.matchMedia = origMatchMedia;
    });

    test('enhanceGroupedPresetSelect wraps backing select idempotently, mirrors classes/disabled, and dispatches change only on actual change', () => {
        document.body.innerHTML = `
            <div class="host">
                <label for="test_preset">Preset</label>
                <select id="test_preset" class="text_pole flex1">
                    <option value="">Default (Built-in plugin-only)</option>
                    <option value="LoosePreset">LoosePreset</option>
                    <option value="DeepPreset">DeepPreset</option>
                </select>
            </div>
        `;
        const select = document.getElementById('test_preset');
        const changeSpy = jest.fn();
        select.addEventListener('change', changeSpy);

        const handle1 = enhanceGroupedPresetSelect(select, {
            resolveModel: () => makeSampleModel(select.value),
        });
        const handle2 = enhanceGroupedPresetSelect(select, {
            resolveModel: () => makeSampleModel(select.value),
        });

        expect(handle2.el).toBe(handle1.el);
        expect(document.querySelectorAll('.luker-gpselect')).toHaveLength(1);
        expect(handle1.el.classList.contains('flex1')).toBe(true);
        expect(handle1.trigger.textContent.trim()).toBe('Default (Built-in plugin-only)');

        // Open and click already-selected option -> closes without spurious change
        handle1.trigger.click();
        const panel1 = document.querySelector('.luker-gpselect-panel');
        expect(panel1).not.toBeNull();
        const defaultOpt = panel1.querySelector('.luker-gpselect-option[data-value=""]');
        defaultOpt.click();
        expect(changeSpy).not.toHaveBeenCalled();
        expect(document.querySelector('.luker-gpselect-panel')).toBeNull();

        // Open and select LoosePreset -> updates select.value and dispatches bubbling change
        handle1.trigger.click();
        const looseOpt = document.querySelector('.luker-gpselect-option[data-value="LoosePreset"]');
        looseOpt.click();
        expect(select.value).toBe('LoosePreset');
        expect(handle1.trigger.textContent.trim()).toBe('LoosePreset');
        expect(changeSpy).toHaveBeenCalledTimes(1);

        // Programmatic sync updates trigger label
        select.value = 'DeepPreset';
        syncGroupedPresetSelect(select);
        expect(handle1.trigger.textContent.trim()).toBe('DeepPreset');
    });

    test('createGroupedPresetSelect exposes synced .value, .disabled, follow styling, dataset on backing select, and fires onChange', () => {
        const onChange = jest.fn();
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange,
            ariaLabel: 'Reference preset',
            className: 'wb-preset-ref-select',
            follow: true,
            dataset: { wbPresetControl: 'reference' },
        });
        document.body.appendChild(widget);

        const backingSelect = widget.querySelector('select[data-wb-preset-control="reference"]');
        const trigger = widget.querySelector('.luker-gpselect-trigger');
        expect(backingSelect).not.toBeNull();
        expect(backingSelect.classList.contains('lw-select')).toBe(true);
        expect(backingSelect.classList.contains('wb-preset-ref-select')).toBe(true);
        expect(trigger.classList.contains('is-follow')).toBe(true);
        expect(widget.value).toBe('');

        widget.value = 'LoosePreset';
        expect(backingSelect.value).toBe('LoosePreset');
        expect(trigger.classList.contains('is-follow')).toBe(false);
        expect(trigger.textContent.trim()).toBe('LoosePreset');

        // Programmatic change event on backing select calls onChange
        backingSelect.value = 'MidPreset';
        backingSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(onChange).toHaveBeenCalledWith('MidPreset');
        expect(trigger.textContent.trim()).toBe('MidPreset');

        // Disabled toggle syncs trigger
        widget.disabled = true;
        expect(backingSelect.disabled).toBe(true);
        expect(trigger.disabled).toBe(true);
    });

    test('groups start collapsed by default, auto-expand selected ancestor chain, and preserve manual toggles across reopens', () => {
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange: jest.fn(),
        });
        document.body.appendChild(widget);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.click();

        // All groups collapsed initially when ungrouped/pinned option is active
        const rootBtn = document.querySelector('.luker-gpselect-group[data-group-id="g-root"]');
        const otherBtn = document.querySelector('.luker-gpselect-group[data-group-id="g-other"]');
        expect(rootBtn.getAttribute('aria-expanded')).toBe('false');
        expect(otherBtn.getAttribute('aria-expanded')).toBe('false');
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-mid"]')).toBeNull();
        expect(document.querySelector('.luker-gpselect-option[data-value="DeepPreset"]')).toBeNull();

        // Manually expand Coding group -> persists on reopen
        otherBtn.click();
        expect(document.querySelector('.luker-gpselect-option[data-value="OtherGroupPreset"]')).not.toBeNull();

        // Close and switch selection to DeepPreset (nested 3 levels deep)
        trigger.click();
        widget.value = 'DeepPreset';
        trigger.click();

        // DeepPreset's entire ancestor chain auto-expands AND manually expanded Coding stays expanded
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-root"]').getAttribute('aria-expanded')).toBe('true');
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-mid"]').getAttribute('aria-expanded')).toBe('true');
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-leaf"]').getAttribute('aria-expanded')).toBe('true');
        expect(document.querySelector('.luker-gpselect-option[data-value="DeepPreset"]')?.getAttribute('aria-selected')).toBe('true');
        expect(document.querySelector('.luker-gpselect-option[data-value="OtherGroupPreset"]')).not.toBeNull();
    });

    test('search filters nested collapsed items, expands matching group name subtrees, shows empty state, and restores collapse on clear', () => {
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange: jest.fn(),
        });
        document.body.appendChild(widget);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.click();

        const search = document.querySelector('.luker-gpselect-search__input');
        expect(document.activeElement).toBe(search);

        // Search inside collapsed 3-level nested group
        search.value = 'deep';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.querySelector('.luker-gpselect-option[data-value="DeepPreset"]')).not.toBeNull();
        expect(document.querySelector('.luker-gpselect-option[data-value="LoosePreset"]')).toBeNull();
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-other"]')).toBeNull();

        // Search matching group name reveals whole subtree
        search.value = 'fantasy';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.querySelector('.luker-gpselect-option[data-value="MidPreset"]')).not.toBeNull();
        expect(document.querySelector('.luker-gpselect-option[data-value="DeepPreset"]')).not.toBeNull();

        // Zero matches renders empty state
        search.value = 'zzzz-no-match';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.querySelector('.luker-gpselect-empty')?.textContent).toBe('No matching presets');

        // Clear restores pre-search collapsed state
        const clearBtn = document.querySelector('.luker-gpselect-search__clear');
        expect(clearBtn.hidden).toBe(false);
        clearBtn.click();
        expect(search.value).toBe('');
        expect(document.querySelector('.luker-gpselect-group[data-group-id="g-root"]').getAttribute('aria-expanded')).toBe('false');
        expect(document.querySelector('.luker-gpselect-option[data-value="DeepPreset"]')).toBeNull();
    });

    test('does not auto-focus search input on coarse-pointer touch devices', () => {
        window.matchMedia = jest.fn((q) => ({ matches: q.includes('pointer: coarse') }));
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange: jest.fn(),
        });
        document.body.appendChild(widget);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.focus();
        trigger.click();

        const search = document.querySelector('.luker-gpselect-search__input');
        expect(document.activeElement).not.toBe(search);
    });

    test('supports keyboard navigation and capturing Escape without closing parent dialog', () => {
        const dialog = document.createElement('dialog');
        dialog.setAttribute('open', '');
        const parentKeydownSpy = jest.fn();
        dialog.addEventListener('keydown', parentKeydownSpy);

        const onChange = jest.fn();
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange,
        });
        dialog.appendChild(widget);
        document.body.appendChild(dialog);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        // Open via ArrowDown on trigger
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));

        const panel = dialog.querySelector('.luker-gpselect-panel');
        expect(panel).not.toBeNull();
        expect(panel.parentElement).toBe(dialog);
        expect(isGroupedPresetSelectActive(dialog)).toBe(true);

        // Escape from inside open panel closes only dropdown and blocks propagation to dialog
        parentKeydownSpy.mockClear();
        const searchInput = panel.querySelector('.luker-gpselect-search__input');
        const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        searchInput.dispatchEvent(escEvent);
        expect(escEvent.defaultPrevented).toBe(true);
        expect(parentKeydownSpy).not.toHaveBeenCalled();
        expect(dialog.querySelector('.luker-gpselect-panel')).toBeNull();
        expect(document.activeElement).toBe(trigger);
        expect(isGroupedPresetSelectActive(dialog)).toBe(false);

        // Reopen, navigate down to Fiction group header, ArrowRight to expand, ArrowDown to Fantasy, ArrowRight to expand, ArrowDown to MidPreset, Enter to select
        trigger.click();
        const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        // Visible rows initially: Default (0, active), Follow active (1), LoosePreset (2), Fiction (3), Coding (4)
        press('ArrowDown'); // Follow active
        press('ArrowDown'); // LoosePreset
        press('ArrowDown'); // Fiction group header
        press('ArrowRight'); // Expand Fiction -> Fantasy header appears
        press('ArrowDown'); // Fantasy header
        press('ArrowRight'); // Expand Fantasy -> MidPreset appears
        press('ArrowDown'); // MidPreset
        press('Enter'); // Select MidPreset

        expect(onChange).toHaveBeenCalledWith('MidPreset');
        expect(widget.value).toBe('MidPreset');
    });

    test('mounts inside surface container, invokes showPopover when available, and closes previous open picker', () => {
        const surface = document.createElement('div');
        surface.className = 'wbench';
        const w1 = createGroupedPresetSelect({ resolveModel: (v) => makeSampleModel(v), value: '' });
        const w2 = createGroupedPresetSelect({ resolveModel: (v) => makeSampleModel(v), value: '' });
        surface.append(w1, w2);
        document.body.appendChild(surface);

        const origShow = HTMLElement.prototype.showPopover;
        const origHide = HTMLElement.prototype.hidePopover;
        const showSpy = jest.fn();
        const hideSpy = jest.fn();
        HTMLElement.prototype.showPopover = showSpy;
        HTMLElement.prototype.hidePopover = hideSpy;

        try {
            w1.querySelector('.luker-gpselect-trigger').click();
            const panel1 = surface.querySelector('.luker-gpselect-panel');
            expect(panel1).not.toBeNull();
            expect(panel1.parentElement).toBe(surface);
            expect(panel1.getAttribute('popover')).toBe('manual');
            expect(showSpy).toHaveBeenCalledTimes(1);

            // Opening w2 closes w1 first
            w2.querySelector('.luker-gpselect-trigger').click();
            expect(hideSpy).toHaveBeenCalledTimes(1);
            expect(surface.querySelectorAll('.luker-gpselect-panel')).toHaveLength(1);
        } finally {
            HTMLElement.prototype.showPopover = origShow;
            HTMLElement.prototype.hidePopover = origHide;
        }
    });

    test('forwards label focus from backing select to visible trigger and mirrors disabled via MutationObserver', async () => {
        document.body.innerHTML = `
            <label for="lbl_sel">Label</label>
            <select id="lbl_sel"><option value="">Default</option></select>
        `;
        const select = document.getElementById('lbl_sel');
        const handle = enhanceGroupedPresetSelect(select, {
            resolveModel: () => makeSampleModel(select.value),
        });

        select.dispatchEvent(new FocusEvent('focus'));
        expect(document.activeElement).toBe(handle.trigger);

        select.disabled = true;
        await Promise.resolve();
        expect(handle.trigger.disabled).toBe(true);
        expect(handle.el.classList.contains('is-disabled')).toBe(true);

        select.disabled = false;
        await Promise.resolve();
        expect(handle.trigger.disabled).toBe(false);
    });

    test('integrates with behavior-summary.js for focus jump, hover/focus sync, and dormant classes', () => {
        document.body.innerHTML = `
            <div id="scope">
                <div id="summary-anchor"></div>
                <select id="bsum_preset">
                    <option value="">Default (Built-in plugin-only)</option>
                    <option value="LoosePreset">LoosePreset</option>
                </select>
            </div>
        `;
        const scope = document.getElementById('scope');
        const anchor = document.getElementById('summary-anchor');
        const select = document.getElementById('bsum_preset');
        const handle = enhanceGroupedPresetSelect(select, {
            resolveModel: () => makeSampleModel(select.value),
        });

        const mounted = mountBehaviorSummary({
            id: 'test-gp-bsum',
            root: scope,
            anchor,
            fields: { preset: '#bsum_preset' },
            readState: () => ({ preset: select.value }),
            build: (state) => ({
                rows: [{
                    role: 'Model',
                    template: 'Preset: ${preset}',
                    tokens: { preset: { text: state.preset || 'Default', field: 'preset' } },
                }],
                dormantFields: state.preset === '' ? ['preset'] : [],
            }),
        });

        // Dormant class lands on backing select (preserving existing unit test contracts)
        expect(select.classList.contains('luker-bsum-field-dormant')).toBe(true);

        // Clicking summary token focuses visible trigger button, NOT hidden backing select
        const tok = scope.querySelector('button.luker-bsum-tok');
        tok.click();
        expect(document.activeElement).toBe(handle.trigger);
        expect(select.classList.contains('luker-bsum-field-pulse')).toBe(true);

        // Focusing visible trigger highlights token
        handle.trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        expect(tok.classList.contains('is-hot')).toBe(true);
        expect(select.classList.contains('luker-bsum-field-linked')).toBe(true);

        mounted.destroy();

        // Also test createBehaviorSummary with container [data-field-key="preset"]
        const cardScope = document.createElement('div');
        const fieldBox = document.createElement('div');
        fieldBox.dataset.fieldKey = 'preset';
        const widget = createGroupedPresetSelect({ resolveModel: (v) => makeSampleModel(v), value: '' });
        fieldBox.appendChild(widget);
        cardScope.appendChild(fieldBox);
        document.body.appendChild(cardScope);

        const card = createBehaviorSummary({
            scopeEl: cardScope,
            build: () => ({
                rows: [{ role: 'Preset', template: '${p}', tokens: { p: { text: 'Default', field: 'preset' } } }],
            }),
        });
        cardScope.prepend(card.el);
        card.el.querySelector('button.luker-bsum-tok').click();
        expect(document.activeElement).toBe(widget.querySelector('.luker-gpselect-trigger'));
        card.destroy();
    });

    test('preserves selected value and auto-expands ancestors when options change before opening', () => {
        const onChange = jest.fn();
        let presets = ['LoosePreset', 'MidPreset', 'CodePreset'];
        let groups = [
            { id: 'g-root', name: 'Fiction', parentId: null, presets: [] },
            { id: 'g-sub', name: 'Fantasy', parentId: 'g-root', presets: ['MidPreset'] },
        ];
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => buildGroupedPresetModel({
                pinned: [{ value: '', label: 'Default' }],
                userItems: presets,
                groups,
                selectedValue: val,
            }),
            value: 'MidPreset',
            onChange,
        });
        document.body.appendChild(widget);

        // Mutate preset list & group ordering so flatOptions shape changes before next open
        presets = ['AddedPreset', 'LoosePreset', 'MidPreset', 'CodePreset'];
        groups = [
            { id: 'g-code', name: 'Coding', parentId: null, presets: ['CodePreset'] },
            { id: 'g-root', name: 'Fiction', parentId: null, presets: [] },
            { id: 'g-sub', name: 'Fantasy', parentId: 'g-root', presets: ['MidPreset'] },
        ];

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.click();

        expect(widget.value).toBe('MidPreset');
        expect(trigger.querySelector('.luker-gpselect-trigger__label').textContent).toBe('MidPreset');
        const panel = document.querySelector('.luker-gpselect-panel');
        expect(panel.querySelector('.luker-gpselect-group[data-group-id="g-root"]').getAttribute('aria-expanded')).toBe('true');
        expect(panel.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').getAttribute('aria-expanded')).toBe('true');
        expect(panel.querySelector('.luker-gpselect-option[data-value="MidPreset"]').getAttribute('aria-selected')).toBe('true');
        expect(onChange).not.toHaveBeenCalled();

        // Closing without picking preserves value; clicking Default still dispatches onChange('')
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(widget.value).toBe('MidPreset');
        trigger.click();
        document.querySelector('.luker-gpselect-panel .luker-gpselect-option[data-value=""]').click();
        expect(onChange).toHaveBeenCalledWith('');
        expect(widget.value).toBe('');
    });

    test('Enter while trigger retains focus selects option without immediately reopening panel', () => {
        window.matchMedia = jest.fn(() => ({ matches: true })); // coarse touch: focus stays on trigger
        const onChange = jest.fn();
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
            onChange,
        });
        document.body.appendChild(widget);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.focus();
        trigger.click();
        expect(document.activeElement).toBe(trigger);
        expect(document.querySelector('.luker-gpselect-panel')).not.toBeNull();

        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

        expect(onChange).toHaveBeenCalledWith('LoosePreset');
        expect(widget.value).toBe('LoosePreset');
        expect(document.querySelector('.luker-gpselect-panel')).toBeNull();
    });

    test('isGroupedPresetSelectActive supports includeFocus option for focused closed trigger', () => {
        const container = document.createElement('div');
        const widget = createGroupedPresetSelect({
            resolveModel: (val) => makeSampleModel(val),
            value: '',
        });
        container.appendChild(widget);
        document.body.appendChild(container);

        const trigger = widget.querySelector('.luker-gpselect-trigger');
        trigger.focus();
        expect(document.activeElement).toBe(trigger);
        expect(isGroupedPresetSelectActive(container)).toBe(false);
        expect(isGroupedPresetSelectActive(container, { includeFocus: true })).toBe(true);

        trigger.blur();
        expect(isGroupedPresetSelectActive(container, { includeFocus: true })).toBe(false);
    });
});
