/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    buildBulkDeleteConfirmBody,
    createSelectionState,
    escapeHtmlText,
} from '../../public/scripts/lens-shared/select-actions.js';
import {
    destroyLukerSelect,
    enhanceLukerSelect,
    refreshOpenLukerSelect,
} from '../../public/scripts/lens-shared/select.js';

function populateSelect(select, names, initial = '') {
    select.textContent = '';
    for (const name of names) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        select.appendChild(opt);
    }
    if (initial) select.value = initial;
}

describe('lens-shared select-actions helpers', () => {
    test('escapeHtmlText escapes all five HTML-significant characters and handles nullish input', () => {
        expect(escapeHtmlText(null)).toBe('');
        expect(escapeHtmlText(undefined)).toBe('');
        expect(escapeHtmlText('<img src="x" onerror=\'a&b\'>'))
            .toBe('&lt;img src=&quot;x&quot; onerror=&#39;a&amp;b&#39;&gt;');
    });

    test('buildBulkDeleteConfirmBody escapes each item and separates with <br>', () => {
        expect(buildBulkDeleteConfirmBody(['Alpha', '<b>Beta</b>'])).toBe('· Alpha<br>· &lt;b&gt;Beta&lt;/b&gt;');
        expect(buildBulkDeleteConfirmBody(null)).toBe('');
    });

    test('createSelectionState normalizes numeric and string values across operations', () => {
        const state = createSelectionState();
        expect(state.size()).toBe(0);
        expect(state.toggle(1)).toBe(true);
        expect(state.has('1')).toBe(true);
        expect(state.has(1)).toBe(true);
        expect(state.toggle('1')).toBe(false);
        expect(state.size()).toBe(0);

        state.add([1, '2', '2']);
        expect(state.values()).toEqual(['1', '2']);
        state.remove(['1']);
        expect(state.values()).toEqual(['2']);
        state.clear();
        expect(state.size()).toBe(0);
    });
});

describe('lens-shared select actionable extensions', () => {
    const origPrompt = window.prompt;
    const origConfirm = window.confirm;

    beforeEach(() => {
        document.body.innerHTML = '';
        window.matchMedia = jest.fn(() => ({ matches: false }));
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-select-native')) {
            destroyLukerSelect(sel);
        }
        document.body.innerHTML = '';
        window.prompt = origPrompt;
        window.confirm = origConfirm;
    });

    test('inline delete honors canDelete, closes panel before invoking onDelete, and leaves Escape/Enter uncaptured', async () => {
        const select = document.createElement('select');
        populateSelect(select, ['Protected', 'UserItem', 'OtherItem'], 'Protected');
        document.body.appendChild(select);

        const changeSpy = jest.fn();
        select.addEventListener('change', changeSpy);
        let openDuringCallback = null;
        const onDelete = jest.fn(async () => {
            openDuringCallback = handle.isOpen();
        });

        const handle = enhanceLukerSelect(select, {
            actions: {
                canDelete: ({ value }) => value !== 'Protected',
                onDelete,
                deleteButtonTitle: 'Delete item',
            },
        });

        handle.open();
        expect(document.querySelector('.luker-select-option[data-value="Protected"] .luker-select-option__delete')).toBeNull();

        const delBtn = document.querySelector('.luker-select-option[data-value="UserItem"] .luker-select-option__delete');
        expect(delBtn).not.toBeNull();
        delBtn.click();

        expect(onDelete).toHaveBeenCalledTimes(1);
        expect(openDuringCallback).toBe(false);
        expect(onDelete.mock.calls[0][0]).toMatchObject({ value: 'UserItem', text: 'UserItem' });
        expect(onDelete.mock.calls[0][0].selectElement).toBe(select);
        expect(select.value).toBe('Protected');
        expect(changeSpy).not.toHaveBeenCalled();
        expect(handle.isOpen()).toBe(false);

        const escEvt = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(escEvt);
        expect(escEvt.defaultPrevented).toBe(false);

        const enterEvt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        document.dispatchEvent(enterEvt);
        expect(enterEvt.defaultPrevented).toBe(false);
        expect(select.value).toBe('Protected');
    });

    test('bulk checkbox column shows toolbar with select-all, count, export, and delete and closes panel before invoking callbacks', async () => {
        const select = document.createElement('select');
        populateSelect(select, ['System', 'ItemA', 'ItemB', 'OtherC'], 'System');
        document.body.appendChild(select);

        const changeSpy = jest.fn();
        select.addEventListener('change', changeSpy);
        let exportOpenDuringCallback = null;
        let deleteOpenDuringCallback = null;
        let exportItems = [];
        let deleteItems = [];
        const onBulkDelete = jest.fn(async (items) => {
            deleteOpenDuringCallback = handle.isOpen();
            deleteItems = items.map((i) => i.value);
        });
        const onBulkExport = jest.fn(async (items) => {
            exportOpenDuringCallback = handle.isOpen();
            exportItems = items.map((i) => i.value);
        });

        const handle = enhanceLukerSelect(select, {
            actions: {
                canDelete: ({ value }) => value !== 'System',
                onBulkDelete,
                bulkDeleteButtonTitle: 'Delete selected',
                onBulkExport,
                bulkExportButtonTitle: 'Export selected',
                selectAllTitle: 'Select all',
                selectedLabel: 'Selected',
            },
        });

        handle.open();
        expect(document.querySelector('.luker-select-bulk-toolbar')).toBeNull();
        expect(document.querySelector('.luker-select-option[data-value="System"] .luker-select-option__checkbox')).toBeNull();

        // Checking ItemA activates bulk toolbar without changing select.value or closing panel
        const cbA = document.querySelector('.luker-select-option[data-value="ItemA"] .luker-select-option__checkbox');
        cbA.click();
        expect(handle.isOpen()).toBe(true);
        expect(select.value).toBe('System');
        expect(changeSpy).not.toHaveBeenCalled();
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 1');

        // While batch mode is active, clicking the row body of ItemB toggles its checkbox
        document.querySelector('.luker-select-option[data-value="ItemB"]').click();
        expect(handle.isOpen()).toBe(true);
        expect(select.value).toBe('System');
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 2');

        // Filter to "Item" and verify select-all reflects all rendered deletable matches
        const search = document.querySelector('.luker-select-search__input');
        search.value = 'Item';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        const selectAll = document.querySelector('.luker-select-bulk-toolbar__select-all');
        expect(selectAll.checked).toBe(true);

        // Clear filter and click select-all to select OtherC too (total 3)
        search.value = '';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        const selectAll2 = document.querySelector('.luker-select-bulk-toolbar__select-all');
        expect(selectAll2.checked).toBe(false);
        selectAll2.click();
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 3');

        // Export closes panel and clears batch mode BEFORE invoking onBulkExport with captured items
        document.querySelector('.luker-select-bulk-toolbar__export').click();
        expect(onBulkExport).toHaveBeenCalledTimes(1);
        expect(exportOpenDuringCallback).toBe(false);
        expect(exportItems).toEqual(['ItemA', 'ItemB', 'OtherC']);
        expect(handle.isOpen()).toBe(false);

        // Re-opening confirms batch mode was cleared cleanly by export
        handle.open();
        expect(document.querySelector('.luker-select-bulk-toolbar')).toBeNull();
        expect(document.querySelector('.luker-select-option[data-value="ItemA"] .luker-select-option__checkbox').checked).toBe(false);

        // Select all 3 again and click delete -> closes panel & clears batch mode before callback
        document.querySelector('.luker-select-option[data-value="ItemA"] .luker-select-option__checkbox').click();
        document.querySelector('.luker-select-bulk-toolbar__select-all').click();
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 3');

        document.querySelector('.luker-select-bulk-toolbar__delete').click();
        expect(onBulkDelete).toHaveBeenCalledTimes(1);
        expect(deleteOpenDuringCallback).toBe(false);
        expect(deleteItems).toEqual(['ItemA', 'ItemB', 'OtherC']);
        expect(handle.isOpen()).toBe(false);

        const escEvt = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(escEvt);
        expect(escEvt.defaultPrevented).toBe(false);
        const enterEvt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        document.dispatchEvent(enterEvt);
        expect(enterEvt.defaultPrevented).toBe(false);
        expect(select.value).toBe('System');

        handle.open();
        expect(document.querySelector('.luker-select-bulk-toolbar')).toBeNull();
    });

    test('presetGroupCallbacks manage nested groups (create, rename, delete, move in/out, collapse/expand) without fake <option> headers', async () => {
        const select = document.createElement('select');
        populateSelect(select, ['Loose', 'GroupedOne'], 'Loose');
        document.body.appendChild(select);

        let groups = [
            { id: 'g1', name: 'Story', parentId: null, presets: ['GroupedOne'] },
        ];
        const membership = new Map([['GroupedOne', 'g1']]);
        let seq = 1;

        const callbacks = {
            getGroups: () => groups.map((g) => ({ ...g })),
            getGroupForPreset: (name) => groups.find((g) => g.id === membership.get(name)) || null,
            getGroupDepth: (groupId) => {
                let d = 0;
                let cur = groups.find((g) => g.id === groupId);
                while (cur?.parentId) {
                    d += 1;
                    cur = groups.find((g) => g.id === cur.parentId);
                }
                return d;
            },
            createGroup: jest.fn(async (name, parentId = null) => {
                const id = `g-new-${++seq}`;
                groups.push({ id, name, parentId: parentId || null, presets: [] });
                return id;
            }),
            renameGroup: jest.fn(async (id, nextName) => {
                const target = groups.find((g) => g.id === id);
                if (target) target.name = nextName;
            }),
            deleteGroup: jest.fn(async (id) => {
                groups = groups.filter((g) => g.id !== id && g.parentId !== id);
                for (const [k, v] of membership.entries()) {
                    if (v === id) membership.delete(k);
                }
            }),
            addToGroup: jest.fn(async (presetName, groupId) => {
                membership.set(presetName, groupId);
            }),
            removeFromGroup: jest.fn(async (presetName) => {
                membership.delete(presetName);
            }),
            rebuild: jest.fn(),
        };

        const handle = enhanceLukerSelect(select, {
            actions: {
                presetGroupCallbacks: callbacks,
            },
        });

        handle.open();

        // Backing <select> contains NO fake group header <option> elements
        expect(select.querySelectorAll('option[data-preset-group-header="true"]')).toHaveLength(0);

        // Story starts collapsed
        const storyHeader = document.querySelector('.luker-select-group[data-group-id="g1"]');
        expect(storyHeader).not.toBeNull();
        expect(storyHeader.getAttribute('aria-expanded')).toBe('false');
        expect(document.querySelector('.luker-select-option[data-value="GroupedOne"]')).toBeNull();

        // Expand Story -> GroupedOne visible
        storyHeader.click();
        expect(document.querySelector('.luker-select-option[data-value="GroupedOne"]')).not.toBeNull();

        // Create subgroup under Story
        window.prompt = jest.fn(() => 'SubStory');
        document.querySelector('.luker-select-group[data-group-id="g1"] [data-action="subgroup"]').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(callbacks.createGroup).toHaveBeenCalledWith('SubStory', 'g1');
        expect(callbacks.rebuild).toHaveBeenCalled();

        // Rename Story
        window.prompt = jest.fn(() => 'Fiction');
        document.querySelector('.luker-select-group[data-group-id="g1"] [data-action="rename"]').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(callbacks.renameGroup).toHaveBeenCalledWith('g1', 'Fiction');
        expect(document.querySelector('.luker-select-group[data-group-id="g1"] .luker-select-group__name').textContent).toBe('Fiction');

        // Move Loose into g1 via row group menu button
        document.querySelector('.luker-select-option[data-value="Loose"] .luker-select-option__group').click();
        const menu = document.querySelector('.luker-select-ctx-menu');
        expect(menu).not.toBeNull();
        const moveBtn = Array.from(menu.querySelectorAll('.luker-select-ctx-menu__item'))
            .find((el) => el.textContent.includes('Fiction') && el.dataset.action === 'move');
        expect(moveBtn).not.toBeNull();
        moveBtn.click();
        await Promise.resolve();
        await Promise.resolve();
        expect(callbacks.addToGroup).toHaveBeenCalledWith('Loose', 'g1');

        // Remove Loose from group via row group menu button
        document.querySelector('.luker-select-option[data-value="Loose"] .luker-select-option__group').click();
        const menu2 = document.querySelector('.luker-select-ctx-menu');
        const removeBtn = menu2.querySelector('[data-action="remove"]');
        expect(removeBtn).not.toBeNull();
        removeBtn.click();
        await Promise.resolve();
        await Promise.resolve();
        expect(callbacks.removeFromGroup).toHaveBeenCalledWith('Loose');

        // Delete Fiction group
        window.confirm = jest.fn(() => true);
        document.querySelector('.luker-select-group[data-group-id="g1"] [data-action="delete"]').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(callbacks.deleteGroup).toHaveBeenCalledWith('g1');
        expect(document.querySelector('.luker-select-group[data-group-id="g1"]')).toBeNull();
        expect(document.querySelector('.luker-select-option[data-value="GroupedOne"]')).not.toBeNull();
    });

    test('group context menu uses top-layer popover and Escape dismisses only the menu while dropdown stays open', () => {
        const select = document.createElement('select');
        populateSelect(select, ['Loose', 'GroupedOne'], 'Loose');
        document.body.appendChild(select);

        const origShow = HTMLElement.prototype.showPopover;
        const origHide = HTMLElement.prototype.hidePopover;
        const shown = [];
        const hidden = [];
        HTMLElement.prototype.showPopover = function () { shown.push(this); };
        HTMLElement.prototype.hidePopover = function () { hidden.push(this); };

        try {
            const handle = enhanceLukerSelect(select, {
                actions: {
                    presetGroupCallbacks: {
                        getGroups: () => [{ id: 'g1', name: 'Story', parentId: null, presets: ['GroupedOne'] }],
                        getGroupForPreset: (name) => (name === 'GroupedOne' ? { id: 'g1', name: 'Story', parentId: null } : null),
                        createGroup: jest.fn(),
                        renameGroup: jest.fn(),
                        deleteGroup: jest.fn(),
                        addToGroup: jest.fn(),
                        removeFromGroup: jest.fn(),
                    },
                },
            });

            handle.open();
            const panel = document.querySelector('.luker-select-panel');
            expect(shown).toContain(panel);

            // Open group context menu — promoted to top-layer popover after panel
            document.querySelector('.luker-select-option[data-value="Loose"] .luker-select-option__group').click();
            const menu = document.querySelector('.luker-select-ctx-menu');
            expect(menu).not.toBeNull();
            expect(menu.getAttribute('popover')).toBe('manual');
            expect(shown).toContain(menu);
            expect(shown.indexOf(menu)).toBeGreaterThan(shown.indexOf(panel));

            // mousedown / touchstart inside menu must stop propagation so drawer auto-close does not fire
            const docMouseDown = jest.fn();
            const docTouchStart = jest.fn();
            document.addEventListener('mousedown', docMouseDown);
            document.addEventListener('touchstart', docTouchStart);
            try {
                menu.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                menu.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
                expect(docMouseDown).not.toHaveBeenCalled();
                expect(docTouchStart).not.toHaveBeenCalled();
            } finally {
                document.removeEventListener('mousedown', docMouseDown);
                document.removeEventListener('touchstart', docTouchStart);
            }

            // Escape closes only the context menu and leaves dropdown open
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(document.querySelector('.luker-select-ctx-menu')).toBeNull();
            expect(hidden).toContain(menu);
            expect(handle.isOpen()).toBe(true);

            // Next Escape closes the dropdown panel itself
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(handle.isOpen()).toBe(false);
            expect(hidden).toContain(panel);
        } finally {
            HTMLElement.prototype.showPopover = origShow;
            HTMLElement.prototype.hidePopover = origHide;
        }
    });

    test('refreshOpenLukerSelect prunes deleted option values from bulk selection and getSelectedItems', () => {
        const select = document.createElement('select');
        populateSelect(select, ['Keep', 'RemoveMe', 'AlsoKeep'], 'Keep');
        document.body.appendChild(select);

        const onBulkDelete = jest.fn();
        const handle = enhanceLukerSelect(select, {
            actions: {
                canDelete: ({ value }) => value !== 'Keep',
                onBulkDelete,
                selectedLabel: 'Selected',
            },
        });

        handle.open();
        document.querySelector('.luker-select-option[data-value="RemoveMe"] .luker-select-option__checkbox').click();
        document.querySelector('.luker-select-option[data-value="AlsoKeep"] .luker-select-option__checkbox').click();
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 2');

        // Delete RemoveMe from backing <select> while panel is open, then refresh
        Array.from(select.options).find((o) => o.value === 'RemoveMe').remove();
        refreshOpenLukerSelect(select);

        expect(handle.isOpen()).toBe(true);
        expect(document.querySelector('.luker-select-bulk-toolbar__count').textContent).toBe('Selected: 1');

        document.querySelector('.luker-select-bulk-toolbar__delete').click();
        expect(onBulkDelete).toHaveBeenCalledTimes(1);
        expect(onBulkDelete.mock.calls[0][0].map((i) => i.value)).toEqual(['AlsoKeep']);
    });
});
