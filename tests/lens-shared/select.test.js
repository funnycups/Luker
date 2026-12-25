/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    createLukerSelect,
    destroyLukerSelect,
    destroyLukerSelectsIn,
    enhanceContainerSelects,
    enhanceLukerSelect,
    ensureLukerSelectStyles,
    isLukerSelectActive,
    refreshOpenLukerSelect,
    syncLukerSelect,
} from '../../public/scripts/lens-shared/select.js';

function populateOptions(select, items) {
    select.textContent = '';
    for (const item of items) {
        const opt = document.createElement('option');
        if (typeof item === 'string') {
            opt.value = item;
            opt.textContent = item;
        } else {
            opt.value = item.value;
            opt.textContent = item.label;
            if (item.disabled) opt.disabled = true;
            if (item.selected) opt.selected = true;
        }
        select.appendChild(opt);
    }
}

describe('lens-shared select engine', () => {
    const origMatchMedia = window.matchMedia;

    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        window.matchMedia = jest.fn(() => ({ matches: false }));
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-select-native')) {
            destroyLukerSelect(sel);
        }
        document.body.innerHTML = '';
        window.matchMedia = origMatchMedia;
    });

    test('ensureLukerSelectStyles injects stylesheet idempotently using scripts/lens-shared/select.css', () => {
        const link1 = ensureLukerSelectStyles(document);
        const link2 = ensureLukerSelectStyles(document);
        expect(link1).not.toBeNull();
        expect(link2).toBe(link1);
        expect(document.querySelectorAll('link[href*="lens-shared/select.css"]')).toHaveLength(1);
    });

    test('single select hides search when flat options < 8 and shows search when >= 8 with filtering', () => {
        const small = document.createElement('select');
        populateOptions(small, ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven']);
        document.body.appendChild(small);

        const smallHandle = enhanceLukerSelect(small);
        smallHandle.open();
        expect(document.querySelector('.luker-select-search__input')).toBeNull();
        expect(document.querySelectorAll('.luker-select-option')).toHaveLength(7);
        smallHandle.close();

        const large = document.createElement('select');
        populateOptions(large, ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta']);
        document.body.appendChild(large);

        const largeHandle = enhanceLukerSelect(large);
        largeHandle.open();
        const search = document.querySelector('.luker-select-search__input');
        expect(search).not.toBeNull();
        search.value = 'gam';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        const visible = document.querySelectorAll('.luker-select-option');
        expect(visible).toHaveLength(1);
        expect(visible[0].dataset.value).toBe('Gamma');
        largeHandle.close();
    });

    test('searchable option explicitly forces search bar on or off', () => {
        const forceOn = createLukerSelect({
            options: ['A', 'B'],
            searchable: true,
        });
        document.body.appendChild(forceOn);
        forceOn.trigger.click();
        expect(document.querySelector('.luker-select-search__input')).not.toBeNull();
        forceOn.destroy();

        const forceOff = createLukerSelect({
            options: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
            searchable: false,
        });
        document.body.appendChild(forceOff);
        forceOff.trigger.click();
        expect(document.querySelector('.luker-select-search__input')).toBeNull();
    });

    test('multi-select renders chips with remove buttons, stays open on toggle, supports allowClear, and preserves selection order', () => {
        const select = document.createElement('select');
        select.multiple = true;
        populateOptions(select, ['A', 'B', 'C', 'D']);
        document.body.appendChild(select);

        const changeSpy = jest.fn();
        select.addEventListener('change', changeSpy);

        const handle = enhanceLukerSelect(select, {
            allowClear: true,
            preserveSelectionOrder: true,
            placeholder: 'Pick providers',
        });

        // Empty state shows placeholder and hides clear button
        expect(handle.trigger.textContent).toContain('Pick providers');
        expect(handle.el.querySelector('.luker-select-clear').hidden).toBe(true);

        // Open panel and pick B then A — panel remains open
        handle.trigger.click();
        expect(handle.isOpen()).toBe(true);
        document.querySelector('.luker-select-option[data-value="B"]').click();
        expect(handle.isOpen()).toBe(true);
        document.querySelector('.luker-select-option[data-value="A"]').click();
        expect(handle.isOpen()).toBe(true);

        const chipValuesAfterBA = () => Array.from(handle.el.querySelectorAll('.luker-select-chip')).map((c) => c.dataset.value);
        const selectedOptionValues = () => Array.from(select.selectedOptions).map((o) => o.value);
        expect(chipValuesAfterBA()).toEqual(['B', 'A']);
        expect(selectedOptionValues()).toEqual(['B', 'A']);
        expect(changeSpy).toHaveBeenCalledTimes(2);

        // Remove B via chip remove button without opening/closing unexpectedly
        handle.el.querySelector('.luker-select-chip[data-value="B"] .luker-select-chip__remove').click();
        expect(chipValuesAfterBA()).toEqual(['A']);
        expect(selectedOptionValues()).toEqual(['A']);

        // Add C -> order is ['A', 'C']
        document.querySelector('.luker-select-option[data-value="C"]').click();
        expect(chipValuesAfterBA()).toEqual(['A', 'C']);
        expect(selectedOptionValues()).toEqual(['A', 'C']);
        expect(Array.from(select.options).slice(-2).map((o) => o.value)).toEqual(['A', 'C']);

        // Clear yields []
        const clearBtn = handle.el.querySelector('.luker-select-clear');
        expect(clearBtn.hidden).toBe(false);
        clearBtn.click();
        expect(chipValuesAfterBA()).toEqual([]);
        expect(selectedOptionValues()).toEqual([]);
        expect(handle.trigger.textContent).toContain('Pick providers');
    });

    test('createLukerSelect exposes value, disabled, options, select, trigger, sync, refresh, destroy for single and multiple modes', () => {
        const onChange = jest.fn();
        const widget = createLukerSelect({
            multiple: true,
            options: [
                { value: 'p1', label: 'Provider One' },
                { value: 'p2', label: 'Provider Two' },
                { value: 'p3', label: 'Provider Three' },
            ],
            value: ['p2', 'p1'],
            preserveSelectionOrder: true,
            onChange,
        });
        document.body.appendChild(widget);

        expect(widget.value).toEqual(['p2', 'p1']);
        expect(widget.options).toHaveLength(3);
        expect(widget.select).toBeInstanceOf(HTMLSelectElement);
        expect(widget.trigger).toBeInstanceOf(HTMLElement);

        widget.value = ['p3'];
        expect(widget.value).toEqual(['p3']);
        expect(Array.from(widget.select.selectedOptions).map((o) => o.value)).toEqual(['p3']);

        widget.disabled = true;
        expect(widget.select.disabled).toBe(true);
        expect(widget.el ?? widget.classList.contains('is-disabled')).toBe(true);

        widget.trigger.click();
        expect(document.querySelector('.luker-select-panel')).toBeNull();

        widget.disabled = false;
        widget.trigger.click();
        document.querySelector('.luker-select-option[data-value="p1"]').click();
        expect(onChange).toHaveBeenCalledWith(['p3', 'p1']);
    });

    test('syncs external option mutations, selectedIndex = -1, disabled, hidden, and displayNone class', async () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: '', label: 'None' },
            { value: 'a', label: 'Alpha' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            placeholder: 'Select one...',
        });
        expect(handle.trigger.textContent.trim()).toBe('None');

        // External selectedIndex = -1 clears displayed label to placeholder
        select.selectedIndex = -1;
        syncLukerSelect(select);
        expect(handle.trigger.textContent.trim()).toBe('Select one...');

        // External option addition reflected on pre-open refresh
        const added = document.createElement('option');
        added.value = 'b';
        added.textContent = 'Beta';
        select.appendChild(added);
        handle.open();
        expect(document.querySelector('.luker-select-option[data-value="b"]')).not.toBeNull();

        // refreshOpenLukerSelect picks up new option while staying open
        const added2 = document.createElement('option');
        added2.value = 'c';
        added2.textContent = 'Gamma';
        select.appendChild(added2);
        refreshOpenLukerSelect(select);
        expect(handle.isOpen()).toBe(true);
        expect(document.querySelector('.luker-select-option[data-value="c"]')).not.toBeNull();

        // Attribute mirroring via MutationObserver
        select.disabled = true;
        await Promise.resolve();
        expect(handle.trigger.disabled).toBe(true);
        expect(handle.el.classList.contains('is-disabled')).toBe(true);
        expect(handle.isOpen()).toBe(false);

        select.hidden = true;
        await Promise.resolve();
        expect(handle.el.hidden).toBe(true);

        select.hidden = false;
        select.classList.add('displayNone');
        await Promise.resolve();
        expect(handle.el.classList.contains('displayNone')).toBe(true);

        select.classList.remove('displayNone');
        select.disabled = false;
        await Promise.resolve();
        expect(handle.el.classList.contains('displayNone')).toBe(false);
        expect(handle.trigger.disabled).toBe(false);
    });

    test('supports custom renderOption, renderSelection, matchOption, and sortOptions', () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: 'org/zeta', label: 'Zeta Model' },
            { value: 'org/alpha', label: 'Alpha Model' },
            { value: 'org/mid', label: 'Middle Model' },
        ]);
        select.value = 'org/alpha';
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            searchable: true,
            sortOptions: (items) => [...items].sort((a, b) => a.label.localeCompare(b.label)),
            matchOption: (query, item) => {
                const q = query.toLowerCase();
                return item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q);
            },
            renderOption: (item, ctx) => {
                const el = document.createElement('div');
                el.className = 'custom-opt';
                el.textContent = `${item.label} [${item.value}]${ctx.selected ? ' *' : ''}`;
                return el;
            },
            renderSelection: (item) => {
                const el = document.createElement('span');
                el.className = 'custom-sel';
                el.textContent = item ? `Chosen: ${item.label}` : 'Empty';
                return el;
            },
        });

        // renderSelection renders in trigger
        expect(handle.trigger.querySelector('.custom-sel')?.textContent).toBe('Chosen: Alpha Model');

        // sortOptions orders rows alphabetically and renderOption renders custom DOM
        handle.open();
        const opts = Array.from(document.querySelectorAll('.luker-select-option'));
        expect(opts.map((o) => o.dataset.value)).toEqual(['org/alpha', 'org/mid', 'org/zeta']);
        expect(opts[0].querySelector('.custom-opt')?.textContent).toBe('Alpha Model [org/alpha] *');
        expect(opts[1].querySelector('.custom-opt')?.textContent).toBe('Middle Model [org/mid]');

        // matchOption matches by value as well as label
        const search = document.querySelector('.luker-select-search__input');
        search.value = 'org/zeta';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        const filtered = document.querySelectorAll('.luker-select-option');
        expect(filtered).toHaveLength(1);
        expect(filtered[0].dataset.value).toBe('org/zeta');
    });

    test('reads native optgroups into collapsible groups and tracks isLukerSelectActive', () => {
        const select = document.createElement('select');
        const g1 = document.createElement('optgroup');
        g1.label = 'OpenAI';
        const o1 = document.createElement('option');
        o1.value = 'gpt-a';
        o1.textContent = 'GPT A';
        g1.appendChild(o1);
        select.appendChild(g1);
        const o2 = document.createElement('option');
        o2.value = 'local';
        o2.textContent = 'Local';
        select.appendChild(o2);
        select.value = 'local';
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select);
        handle.open();
        expect(isLukerSelectActive(select)).toBe(true);
        // Grouped select enables search automatically even with < 8 options
        expect(document.querySelector('.luker-select-search__input')).not.toBeNull();
        expect(document.querySelector('.luker-select-option[data-value="gpt-a"]')).toBeNull();

        document.querySelector('.luker-select-group').click();
        expect(document.querySelector('.luker-select-option[data-value="gpt-a"]')).not.toBeNull();

        handle.close();
        expect(isLukerSelectActive(select)).toBe(false);
        handle.trigger.focus();
        expect(isLukerSelectActive(select, { includeFocus: true })).toBe(true);
    });

    test('single select allowClear button resets value to empty and dispatches change', () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: '', label: 'None' },
            { value: 'one', label: 'One' },
        ]);
        select.value = 'one';
        document.body.appendChild(select);

        const changeSpy = jest.fn();
        select.addEventListener('change', changeSpy);
        const handle = enhanceLukerSelect(select, { allowClear: true });

        const clearBtn = handle.el.querySelector('.luker-select-clear');
        expect(clearBtn.hidden).toBe(false);
        clearBtn.click();
        expect(select.value).toBe('');
        expect(changeSpy).toHaveBeenCalledTimes(1);
        expect(clearBtn.hidden).toBe(true);
    });

    test('createLukerSelect syncs selectedIndex, keeps dataset strictly on backing select, and destroyLukerSelectsIn tears down open popovers', () => {
        const host = document.createElement('div');
        const ctrl = createLukerSelect({
            options: [
                { value: 'a', label: 'Alpha' },
                { value: 'b', label: 'Beta' },
            ],
            value: 'a',
            dataset: { role: 'alpha-picker' },
            ariaLabel: 'Alpha picker',
        });
        host.appendChild(ctrl);
        document.body.appendChild(host);

        // dataset lives strictly on backing <select> so attribute queries hit the real <select>
        expect(host.querySelector('[data-role="alpha-picker"]')).toBe(ctrl.select);
        expect(ctrl.dataset.role).toBeUndefined();

        // selectedIndex = -1 clears backing select and trigger text
        ctrl.selectedIndex = -1;
        expect(ctrl.selectedIndex).toBe(-1);
        expect(ctrl.select.selectedIndex).toBe(-1);
        expect(ctrl.value).toBe('');
        expect(ctrl.trigger.querySelector('.luker-select-trigger__label')?.classList.contains('is-placeholder')).toBe(true);

        ctrl.selectedIndex = 1;
        expect(ctrl.value).toBe('b');
        expect(ctrl.trigger.textContent).toContain('Beta');

        // Open popover then call destroyLukerSelectsIn -> panel removed, select restored, Escape no longer active
        ctrl.trigger.click();
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();
        expect(isLukerSelectActive(host)).toBe(true);

        destroyLukerSelectsIn(host);
        expect(document.querySelector('.luker-select-panel')).toBeNull();
        expect(isLukerSelectActive(host)).toBe(false);
        expect(host.querySelector('.luker-select')).toBeNull();
        expect(host.querySelector('select.luker-select-native')).toBeNull();
    });

    test('bridges jQuery .val().trigger("change") to sync trigger label and unbinds .lukerSelect on destroy', () => {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const jqSource = fs.readFileSync(
            path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
            'utf8',
        );
        const origJQuery = window.jQuery;
        const origDollar = window.$;
        const factory = new Function('window', 'document', jqSource);
        factory.call(window, window, document);
        try {
            const select = document.createElement('select');
            populateOptions(select, [
                { value: 'a', label: 'Alpha', selected: true },
                { value: 'b', label: 'Beta' },
            ]);
            document.body.appendChild(select);

            const handle = enhanceLukerSelect(select);
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Alpha');

            const boundBefore = (window.jQuery._data(select, 'events')?.change || [])
                .filter((ev) => ev.namespace === 'lukerSelect');
            expect(boundBefore).toHaveLength(1);

            window.jQuery(select).val('b').trigger('change');
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Beta');

            select.value = 'a';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Alpha');

            destroyLukerSelect(select);
            const boundAfter = (window.jQuery._data(select, 'events')?.change || [])
                .filter((ev) => ev.namespace === 'lukerSelect');
            expect(boundAfter).toHaveLength(0);
        } finally {
            window.jQuery = origJQuery;
            window.$ = origDollar;
        }
    });

    test('readNativeModel omits hidden options from dropdown list while preserving selected trigger label', () => {
        const flat = document.createElement('select');
        const hiddenOpt = document.createElement('option');
        hiddenOpt.value = 'search';
        hiddenOpt.textContent = 'Search';
        hiddenOpt.hidden = true;
        hiddenOpt.selected = true;
        flat.appendChild(hiddenOpt);
        const optA = document.createElement('option');
        optA.value = 'a';
        optA.textContent = 'Alpha';
        flat.appendChild(optA);
        const optB = document.createElement('option');
        optB.value = 'b';
        optB.textContent = 'Beta';
        flat.appendChild(optB);
        document.body.appendChild(flat);

        const flatHandle = enhanceLukerSelect(flat);
        expect(flatHandle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Search');
        flatHandle.open();
        expect(Array.from(document.querySelectorAll('.luker-select-option'), (el) => el.dataset.value))
            .toEqual(['a', 'b']);
        flatHandle.close();

        const grouped = document.createElement('select');
        const group = document.createElement('optgroup');
        group.label = 'Group';
        const gHidden = document.createElement('option');
        gHidden.value = 'hidden-g';
        gHidden.textContent = 'Hidden G';
        gHidden.hidden = true;
        const gShown = document.createElement('option');
        gShown.value = 'shown-g';
        gShown.textContent = 'Shown G';
        group.appendChild(gHidden);
        group.appendChild(gShown);
        grouped.appendChild(group);
        document.body.appendChild(grouped);

        const groupedHandle = enhanceLukerSelect(grouped);
        groupedHandle.open();
        document.querySelector('.luker-select-group').click();
        expect(Array.from(document.querySelectorAll('.luker-select-option'), (el) => el.dataset.value))
            .toEqual(['shown-g']);
        groupedHandle.close();
    });

    test('ignores Enter, Escape, and Arrow keys during IME composition (isComposing or keyCode 229)', () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: 'a', label: 'Alpha', selected: true },
            { value: 'b', label: 'Beta' },
            { value: 'c', label: 'Gamma' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, { searchable: true });
        handle.open();
        const searchInput = document.querySelector('.luker-select-search__input');
        expect(searchInput).not.toBeNull();

        // Active row starts at 'a' (index 0); move to 'b' normally first, then test IME guard
        const imeDown = new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true });
        searchInput.dispatchEvent(imeDown);
        expect(document.querySelector('.luker-select-option[data-active="true"]')?.dataset.value).toBe('a');

        const ime229Down = new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true });
        searchInput.dispatchEvent(ime229Down);
        expect(document.querySelector('.luker-select-option[data-active="true"]')?.dataset.value).toBe('a');

        // Normal ArrowDown moves active row to 'b'
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        expect(document.querySelector('.luker-select-option[data-active="true"]')?.dataset.value).toBe('b');

        // IME Enter must NOT select 'b' or close dropdown
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);
        expect(select.value).toBe('a');

        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);
        expect(select.value).toBe('a');

        // IME Escape must NOT close dropdown
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);

        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);

        // Non-IME Enter selects 'b' and closes dropdown
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(false);
        expect(select.value).toBe('b');
    });

    test('observes subtree option and optgroup mutations and recomputes model on native change events', async () => {
        const select = document.createElement('select');
        const group = document.createElement('optgroup');
        group.label = 'Tier 1';
        const optA = document.createElement('option');
        optA.value = 'a';
        optA.textContent = 'Alpha';
        optA.selected = true;
        group.appendChild(optA);
        select.appendChild(group);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select);
        expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Alpha');

        // Synchronous text edit + change event updates trigger immediately before microtasks
        optA.textContent = 'Alpha Renamed Sync';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Alpha Renamed Sync');

        // Subtree MutationObserver updates open panel and trigger without manual sync()
        handle.open();
        group.label = 'Tier Prime';
        optA.firstChild.data = 'Alpha CharacterData';
        const optB = document.createElement('option');
        optB.value = 'b';
        optB.textContent = 'Beta Dynamic';
        optB.disabled = true;
        group.appendChild(optB);

        await Promise.resolve();
        await Promise.resolve();

        expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Alpha CharacterData');
        expect(document.querySelector('.luker-select-group__name')?.textContent).toBe('Tier Prime');
        const optionRows = Array.from(document.querySelectorAll('.luker-select-option'));
        expect(optionRows.map((el) => el.dataset.value)).toEqual(['a', 'b']);
        expect(optionRows[1].getAttribute('aria-disabled') || String(optionRows[1].disabled)).toBe('true');

        handle.close();
    });

    test('syncs direct select.value, select.selectedIndex, and silent jQuery .val() writes and skips select2-hidden-accessible in enhanceContainerSelects', () => {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const jqSource = fs.readFileSync(
            path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
            'utf8',
        );
        const origJQuery = window.jQuery;
        const origDollar = window.$;
        const factory = new Function('window', 'document', jqSource);
        factory.call(window, window, document);

        try {
            const container = document.createElement('div');
            const normalSelect = document.createElement('select');
            populateOptions(normalSelect, [
                { value: 'none', label: 'None', selected: true },
                { value: 'merge', label: 'Merge' },
                { value: 'strict', label: 'Strict' },
            ]);
            const legacySelect2 = document.createElement('select');
            legacySelect2.classList.add('select2-hidden-accessible');
            populateOptions(legacySelect2, [{ value: 'x', label: 'Legacy' }]);
            container.append(normalSelect, legacySelect2);
            document.body.appendChild(container);

            const handles = enhanceContainerSelects(container);
            expect(handles).toHaveLength(1);
            expect(handles[0].select).toBe(normalSelect);
            expect(legacySelect2.classList.contains('luker-select-native')).toBe(false);

            const handle = handles[0];
            // Direct native .value assignment without dispatching change
            normalSelect.value = 'merge';
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Merge');

            // Direct native .selectedIndex assignment without dispatching change
            normalSelect.selectedIndex = 2;
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('Strict');

            // Silent jQuery .val() without .trigger('change')
            window.jQuery(normalSelect).val('none');
            expect(handle.trigger.querySelector('.luker-select-trigger__label')?.textContent).toBe('None');

            // Destroy restores clean instance descriptors on selectEl
            destroyLukerSelect(normalSelect);
            expect(Object.getOwnPropertyDescriptor(normalSelect, 'value')).toBeUndefined();
            expect(Object.getOwnPropertyDescriptor(normalSelect, 'selectedIndex')).toBeUndefined();
        } finally {
            window.jQuery = origJQuery;
            window.$ = origDollar;
        }
    });

    test('closes open dropdown panel automatically when trigger becomes hidden via drawer close or zero client rects', () => {
        const drawer = document.createElement('div');
        drawer.className = 'openDrawer';
        const selectEl = document.createElement('select');
        populateOptions(selectEl, [
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta' },
        ]);
        drawer.appendChild(selectEl);
        document.body.appendChild(drawer);

        const handle = enhanceLukerSelect(selectEl);
        handle.open();
        expect(handle.isOpen()).toBe(true);

        // Drawer switches to closedDrawer (display: none) -> reposition closes panel
        drawer.classList.remove('openDrawer');
        drawer.classList.add('closedDrawer');
        window.dispatchEvent(new Event('resize'));
        expect(handle.isOpen()).toBe(false);

        // Reopen with visible drawer, then simulate zero client rects (layout hidden)
        drawer.classList.remove('closedDrawer');
        drawer.classList.add('openDrawer');
        handle.open();
        expect(handle.isOpen()).toBe(true);
        handle.trigger.getClientRects = () => [];
        window.dispatchEvent(new Event('resize'));
        expect(handle.isOpen()).toBe(false);
    });

    test('yields pointerdown and Escape to external .lw-dialog-backdrop and open <dialog> even when closing sibling dialogs follow', async () => {
        const { confirmDialog } = await import('../../public/scripts/lens-shared/ui.js');
        const workbench = document.createElement('div');
        workbench.className = 'wbench';
        const selectEl = document.createElement('select');
        populateOptions(selectEl, [
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta' },
        ]);
        workbench.appendChild(selectEl);
        document.body.appendChild(workbench);

        const handle = enhanceLukerSelect(selectEl);
        handle.open();
        expect(handle.isOpen()).toBe(true);

        // 1. Opening a confirmDialog (.lw-dialog-backdrop) over the workbench select must not close
        //    the dropdown on pointerdown inside the backdrop, and Escape must dismiss only the modal.
        const confirmPromise = confirmDialog(document.body, { title: 'Delete group?' });
        const backdrop = document.querySelector('.lw-dialog-backdrop');
        expect(backdrop).not.toBeNull();
        const okBtn = backdrop.querySelector('.lw-btn.is-primary');
        okBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(await confirmPromise).toBe(false);
        expect(document.querySelector('.lw-dialog-backdrop')).toBeNull();
        expect(handle.isOpen()).toBe(true);

        // 2. An open <dialog> followed by a closing <dialog> still blocks Escape from the select below it.
        const openDlg = document.createElement('dialog');
        openDlg.setAttribute('open', '');
        const closingDlg = document.createElement('dialog');
        closingDlg.setAttribute('open', '');
        closingDlg.setAttribute('closing', '');
        document.body.append(openDlg, closingDlg);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(true);

        openDlg.remove();
        closingDlg.remove();

        // Now Escape closes the select panel itself
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(handle.isOpen()).toBe(false);
        handle.destroy();
    });
});
