/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    destroyLukerSelect,
    destroyLukerSelectsIn,
    enhanceLukerSelect,
    syncLukerSelect,
} from '../../public/scripts/lens-shared/select.js';

function populateOptions(select, items) {
    select.textContent = '';
    for (const item of items) {
        const opt = document.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        if (item.disabled) opt.disabled = true;
        if (item.selected) opt.selected = true;
        select.appendChild(opt);
    }
}

function normalizeForMatch(value) {
    return String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function matchLabelOrValue(query, item) {
    const q = normalizeForMatch(query);
    return normalizeForMatch(item.label).includes(q)
        || normalizeForMatch(item.value).includes(q);
}

describe('classic Select2 migration contracts on luker-select', () => {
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

    test('renders rich model cards via renderOption and shortened chip text via renderSelection', () => {
        const select = document.createElement('select');
        select.multiple = true;
        populateOptions(select, [
            { value: '', label: 'Select a model' },
            { value: 'acme/atlas-large', label: 'Atlas Large (full metadata label)', selected: true },
            { value: 'nebula/fast-7b', label: 'Nebula Fast (full metadata label)' },
        ]);
        document.body.appendChild(select);

        const metadata = new Map([
            ['acme/atlas-large', { title: 'Atlas Large', ctx: 128000, price: 'Free' }],
            ['nebula/fast-7b', { title: 'Nebula Fast', ctx: 32000, price: '200k t/$' }],
        ]);

        const handle = enhanceLukerSelect(select, {
            placeholder: 'Select models',
            allowClear: true,
            closeOnSelect: false,
            renderSelection: (item) => item?.value ?? '',
            renderOption: (item) => {
                const info = metadata.get(item.element?.value);
                if (!item.value || !info) {
                    return item.label;
                }
                const card = document.createElement('div');
                card.className = 'flex-container flexFlowColumn';
                const title = document.createElement('strong');
                title.textContent = info.title;
                const meta = document.createElement('small');
                meta.textContent = `${info.ctx} ctx | ${info.price}`;
                card.append(title, meta);
                return card;
            },
        });

        const chipLabel = handle.el.querySelector('.luker-select-chip__label');
        expect(chipLabel?.textContent).toBe('acme/atlas-large');

        handle.open();
        const rows = Array.from(document.querySelectorAll('.luker-select-option'));
        expect(rows).toHaveLength(3);
        expect(rows[0].textContent).toContain('Select a model');
        expect(rows[0].querySelector('strong')).toBeNull();
        expect(rows[1].querySelector('strong')?.textContent).toBe('Atlas Large');
        expect(rows[1].querySelector('small')?.textContent).toBe('128000 ctx | Free');
        expect(rows[2].querySelector('strong')?.textContent).toBe('Nebula Fast');
    });

    test('matchOption filters by both label and option value case- and accent-insensitively', () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: 'acme/atlas-pro', label: 'Atlas Café Edition' },
            { value: 'zephyr/mini-3b', label: 'Zephyr Mini' },
            { value: 'orion/reasoner-v2', label: 'Orion Reasoner' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            searchable: true,
            matchOption: matchLabelOrValue,
        });
        handle.open();

        const search = document.querySelector('.luker-select-search__input');
        expect(search).not.toBeNull();

        search.value = 'ORION/REASONER';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        let visible = Array.from(document.querySelectorAll('.luker-select-option')).map((el) => el.dataset.value);
        expect(visible).toEqual(['orion/reasoner-v2']);

        search.value = 'cafe';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        visible = Array.from(document.querySelectorAll('.luker-select-option')).map((el) => el.dataset.value);
        expect(visible).toEqual(['acme/atlas-pro']);
    });

    test('preserveSelectionOrder with sortOptions lists alphabetically and reorders backing options on select', () => {
        const select = document.createElement('select');
        select.multiple = true;
        populateOptions(select, [
            { value: 'zeta', label: 'Zeta' },
            { value: 'alpha', label: 'Alpha' },
            { value: 'middle', label: 'Middle' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            searchable: true,
            closeOnSelect: false,
            sortOptions: (items) => items.sort((a, b) => a.label.localeCompare(b.label)),
            preserveSelectionOrder: true,
        });

        handle.open();
        const optionLabels = Array.from(document.querySelectorAll('.luker-select-option')).map((el) => el.dataset.value);
        expect(optionLabels).toEqual(['alpha', 'middle', 'zeta']);

        document.querySelector('.luker-select-option[data-value="zeta"]').click();
        document.querySelector('.luker-select-option[data-value="alpha"]').click();
        document.querySelector('.luker-select-option[data-value="middle"]').click();

        expect(Array.from(select.options, (opt) => opt.value)).toEqual(['zeta', 'alpha', 'middle']);
        expect(Array.from(handle.el.querySelectorAll('.luker-select-chip'), (el) => el.dataset.value))
            .toEqual(['zeta', 'alpha', 'middle']);

        document.querySelector('.luker-select-option[data-value="alpha"]').click();
        expect(Array.from(select.selectedOptions, (opt) => opt.value)).toEqual(['zeta', 'middle']);
        expect(Array.from(handle.el.querySelectorAll('.luker-select-chip'), (el) => el.dataset.value))
            .toEqual(['zeta', 'middle']);
    });

    test('multi-select enhancement stays active under mobile and coarse-pointer media queries', () => {
        window.matchMedia = jest.fn((query) => ({
            matches: query.includes('max-width') || query.includes('coarse') || query.includes('hover: none'),
        }));

        const select = document.createElement('select');
        select.multiple = true;
        populateOptions(select, [
            { value: 'normal', label: 'Normal', selected: true },
            { value: 'continue', label: 'Continue' },
            { value: 'regenerate', label: 'Regenerate' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            placeholder: 'All types (default)',
            allowClear: true,
            closeOnSelect: false,
        });

        expect(handle.el.classList.contains('luker-select')).toBe(true);
        expect(handle.el.classList.contains('is-multiple')).toBe(true);
        expect(handle.el.querySelectorAll('.luker-select-chip')).toHaveLength(1);

        const changeEvents = [];
        select.addEventListener('change', () => {
            changeEvents.push(Array.from(select.selectedOptions, (opt) => opt.value));
        });

        handle.open();
        expect(document.querySelector('.luker-select-panel')).not.toBeNull();
        expect(document.querySelector('.luker-select-search__input')).not.toBeNull();

        document.querySelector('.luker-select-option[data-value="continue"]').click();
        expect(changeEvents.at(-1)).toEqual(['normal', 'continue']);

        handle.el.querySelector('.luker-select-clear').click();
        expect(changeEvents.at(-1)).toEqual([]);
        expect(handle.el.querySelectorAll('.luker-select-chip')).toHaveLength(0);
        expect(handle.el.querySelector('.luker-select-trigger__placeholder')?.textContent).toBe('All types (default)');
    });

    test('single select with no empty option starts unselected when selectedIndex is -1 and clears cleanly', () => {
        const select = document.createElement('select');
        populateOptions(select, [
            { value: 't1', label: 'Sci-Fi' },
            { value: 't2', label: 'Mystery' },
        ]);
        select.selectedIndex = -1;
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            placeholder: 'Select tag to merge into',
            allowClear: true,
        });

        expect(select.selectedIndex).toBe(-1);
        expect(handle.el.querySelector('.luker-select-trigger__label')?.textContent).toBe('Select tag to merge into');
        expect(handle.el.querySelector('.luker-select-clear')?.hidden).toBe(true);

        handle.open();
        document.querySelector('.luker-select-option[data-value="t2"]').click();
        expect(select.value).toBe('t2');
        expect(handle.el.querySelector('.luker-select-clear')?.hidden).toBe(false);

        handle.el.querySelector('.luker-select-clear').click();
        expect(select.selectedIndex).toBe(-1);
        expect(handle.el.querySelector('.luker-select-trigger__label')?.textContent).toBe('Select tag to merge into');
    });

    test('syncLukerSelect refreshes appended options and disabled flags including while open', () => {
        const select = document.createElement('select');
        select.multiple = true;
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            placeholder: 'Select providers',
            closeOnSelect: false,
        });

        populateOptions(select, [
            { value: 'p1', label: 'Provider One', selected: true },
            { value: 'p2', label: 'Provider Two' },
        ]);
        syncLukerSelect(select);

        expect(Array.from(handle.el.querySelectorAll('.luker-select-chip'), (el) => el.dataset.value)).toEqual(['p1']);

        handle.open();
        select.options[1].disabled = true;
        syncLukerSelect(select);

        const disabledRow = document.querySelector('.luker-select-option[data-value="p2"]');
        expect(disabledRow?.disabled).toBe(true);
        expect(disabledRow?.classList.contains('is-disabled')).toBe(true);
    });

    test('destroyLukerSelectsIn tears down all enhanced controls within a container', () => {
        const container = document.createElement('div');
        const first = document.createElement('select');
        first.multiple = true;
        populateOptions(first, [{ value: 'a', label: 'Alpha', selected: true }]);
        const second = document.createElement('select');
        second.multiple = true;
        populateOptions(second, [{ value: 'b', label: 'Beta' }]);
        container.append(first, second);
        document.body.appendChild(container);

        const h1 = enhanceLukerSelect(first);
        enhanceLukerSelect(second);
        h1.open();

        destroyLukerSelectsIn(container);

        expect(container.querySelectorAll('.luker-select')).toHaveLength(0);
        expect(document.querySelectorAll('.luker-select-panel')).toHaveLength(0);
        expect(container.querySelectorAll('select')).toHaveLength(2);
    });

    test('renders option row as non-button div when renderOption includes interactive links and lets link clicks proceed natively', () => {
        const select = document.createElement('select');
        select.multiple = true;
        populateOptions(select, [
            { value: 'model-a', label: 'Model A' },
            { value: 'model-b', label: 'Model B' },
        ]);
        document.body.appendChild(select);

        const handle = enhanceLukerSelect(select, {
            closeOnSelect: false,
            renderOption: (item) => {
                const wrap = document.createElement('div');
                const title = document.createElement('strong');
                title.textContent = item.label;
                wrap.appendChild(title);
                if (item.value === 'model-a') {
                    const link = document.createElement('a');
                    link.href = 'https://example.com';
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer';
                    link.className = 'model-details-link';
                    link.textContent = '?';
                    wrap.appendChild(link);
                }
                return wrap;
            },
        });

        handle.open();
        const rowA = document.querySelector('.luker-select-option[data-value="model-a"]');
        const rowB = document.querySelector('.luker-select-option[data-value="model-b"]');
        expect(rowA?.tagName).not.toBe('BUTTON');
        expect(rowB?.tagName).toBe('BUTTON');

        const link = rowA.querySelector('a.model-details-link');
        const linkClick = new MouseEvent('click', { bubbles: true, cancelable: true });
        link.dispatchEvent(linkClick);
        expect(linkClick.defaultPrevented).toBe(false);
        expect(select.options[0].selected).toBe(false);

        rowA.querySelector('strong').click();
        expect(select.options[0].selected).toBe(true);
    });

    test('enhances top-level select from a multi-root fragment after mounting inside a dialog', () => {
        const template = document.createElement('template');
        template.innerHTML = [
            '<h3>Delete Tag</h3>',
            '<div class="m-t-2">Pick a tag:</div>',
            '<select id="merge_tag_select">',
            '    <option value="">--- None ---</option>',
            '    <option value="t1">Sci-Fi</option>',
            '    <option value="t2">Mystery</option>',
            '</select>',
        ].join('\n');

        const dialog = document.createElement('dialog');
        dialog.setAttribute('open', '');
        dialog.appendChild(template.content.cloneNode(true));
        document.body.appendChild(dialog);

        const mergeTagSelect = dialog.querySelector('#merge_tag_select');
        expect(mergeTagSelect).toBeInstanceOf(HTMLSelectElement);
        mergeTagSelect.querySelector('option[value=""]')?.remove();
        mergeTagSelect.selectedIndex = -1;

        const handle = enhanceLukerSelect(mergeTagSelect, {
            placeholder: 'Select tag to merge into',
            allowClear: true,
        });
        handle.el.style.width = '50%';

        expect(dialog.querySelector('.luker-select')).toBe(handle.el);
        expect(handle.el.contains(mergeTagSelect)).toBe(true);

        handle.open();
        dialog.querySelector('.luker-select-option[data-value="t2"]').click();
        expect(dialog.querySelector('#merge_tag_select').value).toBe('t2');

        destroyLukerSelect(mergeTagSelect);
        expect(dialog.querySelector('.luker-select')).toBeNull();
        expect(dialog.querySelector('#merge_tag_select').value).toBe('t2');
    });

    test('migrates first-party layout stylesheets from dangling .select2-* rules to .luker-select and .luker-tag-input', () => {
        const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

        const styleCss = stripComments(fs.readFileSync(path.join(repoRoot, 'public/style.css'), 'utf8'));
        const mobileCss = stripComments(fs.readFileSync(path.join(repoRoot, 'public/css/mobile-styles.css'), 'utf8'));
        const worldInfoCss = stripComments(fs.readFileSync(path.join(repoRoot, 'public/css/world-info.css'), 'utf8'));
        const promptManagerCss = stripComments(fs.readFileSync(path.join(repoRoot, 'public/css/promptmanager.css'), 'utf8'));

        expect(styleCss).not.toMatch(/\.select2-/);
        expect(mobileCss).not.toMatch(/\.select2-/);
        expect(worldInfoCss).not.toMatch(/\.select2-/);
        expect(promptManagerCss).not.toMatch(/\.select2-/);

        expect(styleCss).toContain('#openai_api-presets .preset_manager_select_row > .luker-select');
        expect(mobileCss).not.toContain('select[multiple]:not(.select2-hidden-accessible)');
        expect(worldInfoCss).toContain('#WIMultiSelector .luker-select-trigger.is-multiple');
        expect(worldInfoCss).toContain('.luker-select:has(> #world_editor_select)');
        expect(promptManagerCss).toContain('.completion_prompt_manager_popup_entry_form .luker-select');
    });
});
