/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
    computePrimarySwap,
    openCharacterLorebookDialog,
    openChatLorebookDialog,
    openPersonaLorebookDialog,
} from '../../public/scripts/world-info/lorebook-binding-dialogs.js';

const POPUP_TYPE = {
    TEXT: 1,
    CONFIRM: 2,
    INPUT: 3,
    DISPLAY: 4,
};

function createTestPopupClass(openPopups) {
    return class TestPopup {
        constructor(content, type, inputValue = '', options = {}) {
            this.content = content;
            this.type = type;
            this.inputValue = inputValue;
            this.options = options;
            this.dlg = document.createElement('dialog');
            this.dlg.className = 'popup';
            if (content instanceof Node) {
                this.dlg.appendChild(content);
            } else {
                this.dlg.textContent = String(content ?? '');
            }
            this._closed = false;
            this._resolve = null;
            this._promise = new Promise((resolve) => {
                this._resolve = resolve;
            });
            openPopups.push(this);
        }

        async show() {
            this.dlg.setAttribute('open', '');
            this.dlg.showModal = () => {};
            this.dlg.close = () => {
                this.dlg.removeAttribute('open');
            };
            document.body.appendChild(this.dlg);
            if (typeof this.options.onOpen === 'function') {
                await this.options.onOpen(this);
            }
            return this._promise;
        }

        async completeCancelled() {
            if (this._closed) return undefined;
            this._closed = true;
            this.dlg.removeAttribute('open');
            if (typeof this.options.onClose === 'function') {
                await this.options.onClose(this);
            }
            this.dlg.remove();
            this._resolve(null);
            return undefined;
        }
    };
}

function createToastrMock() {
    return {
        info: jest.fn(),
        success: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
    };
}

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('computePrimarySwap', () => {
    test('swaps target extra into primary and demotes existing primary without losing books', () => {
        expect(computePrimarySwap('BookA', 'BookB', ['BookB', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC', 'BookA'],
        });
    });

    test('sets primary and removes target when current primary is empty', () => {
        expect(computePrimarySwap('', 'BookB', ['BookB', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC'],
        });
    });

    test('deduplicates extras and avoids duplicating promoted target or demoted primary', () => {
        expect(computePrimarySwap('BookA', 'BookB', ['BookB', 'BookC', 'BookA', 'BookC'])).toEqual({
            nextPrimary: 'BookB',
            nextExtras: ['BookC', 'BookA'],
        });
    });

    test('preserves state when target extra is empty', () => {
        expect(computePrimarySwap('BookA', '   ', ['BookB', 'BookB', ''])).toEqual({
            nextPrimary: 'BookA',
            nextExtras: ['BookB'],
        });
    });
});

describe('openCharacterLorebookDialog', () => {
    const openPopups = [];

    afterEach(async () => {
        while (openPopups.length > 0) {
            const p = openPopups.pop();
            await p.completeCancelled();
        }
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    function openDialog(overrides = {}) {
        const toastr = overrides.toastr ?? createToastrMock();
        const Popup = createTestPopupClass(openPopups);
        const onUpdatePrimary = overrides.onUpdatePrimary ?? jest.fn(async () => true);
        const onUpdateExtras = overrides.onUpdateExtras ?? jest.fn();
        const onCreateWorld = overrides.onCreateWorld ?? jest.fn(async () => true);
        const onOpenEditor = overrides.onOpenEditor ?? jest.fn();
        const onRefreshWorldNames = overrides.onRefreshWorldNames ?? null;

        const done = openCharacterLorebookDialog({
            chid: 0,
            character: { data: { name: 'Lyra', extensions: { world: '' } } },
            creating: false,
            fileName: 'lyra.png',
            charName: 'Lyra',
            primaryName: 'Alpha',
            extraNames: ['Beta'],
            worldNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
            onUpdatePrimary,
            onUpdateExtras,
            onCreateWorld,
            onOpenEditor,
            onRefreshWorldNames,
            translate: (s) => s,
            Popup,
            POPUP_TYPE,
            toastr,
            ...overrides,
        });

        const popup = openPopups[openPopups.length - 1];
        return {
            done,
            popup,
            dlg: popup.dlg,
            toastr,
            onUpdatePrimary,
            onUpdateExtras,
            onCreateWorld,
            onOpenEditor,
            onRefreshWorldNames,
        };
    }

    test('primary selector uses searchable luker-select with allowClear; missing primary renders marked missing and can be unbound', async () => {
        const ctx = openDialog({
            primaryName: 'GoneBook',
            extraNames: ['Beta'],
            worldNames: ['Alpha', 'Beta'],
        });
        await flushMicrotasks();

        const primaryWrapper = ctx.dlg.querySelector('.luker-lorebook-primary-select.luker-select');
        expect(primaryWrapper).not.toBeNull();
        const primarySelect = primaryWrapper.querySelector('select.character_world_info_selector');
        expect(primarySelect).not.toBeNull();
        expect(primarySelect.value).toBe('GoneBook');

        // Trigger shows missing badge and clear button is available (allowClear: true).
        expect(primaryWrapper.querySelector('.luker-lorebook-badge.is-missing')?.textContent).toBe('Missing');
        const clearBtn = primaryWrapper.querySelector('.luker-select-clear');
        expect(clearBtn).not.toBeNull();
        expect(clearBtn.hidden).toBe(false);

        // Opening the primary dropdown renders a search input (searchable: true).
        primaryWrapper.querySelector('.luker-select-trigger').click();
        const searchInput = ctx.dlg.querySelector('.luker-select-search__input');
        expect(searchInput).not.toBeNull();

        // Missing primary disables Open editor, while Unbind remains enabled.
        const openBtn = ctx.dlg.querySelector('[data-action="open-primary-editor"]');
        const unbindBtn = ctx.dlg.querySelector('[data-action="unbind-primary"]');
        expect(openBtn.disabled).toBe(true);
        expect(unbindBtn.disabled).toBe(false);

        // Clicking Unbind clears primary binding and persists empty string.
        unbindBtn.click();
        await flushMicrotasks();

        expect(ctx.onUpdatePrimary).toHaveBeenCalledWith('');
        expect(primarySelect.value).toBe('');
        expect(primaryWrapper.querySelector('.luker-lorebook-badge.is-missing')).toBeNull();
        expect(unbindBtn.disabled).toBe(true);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('additional add selector excludes primary and already-bound extras, appends on select, and resets to empty', async () => {
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta'],
            worldNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
        });
        await flushMicrotasks();

        const getAddValues = () => Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        );
        expect(getAddValues()).toEqual(['', 'Gamma', 'Delta']);

        const addSelect = ctx.dlg.querySelector('.luker-lorebook-add-select select');
        addSelect.value = 'Gamma';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(ctx.onUpdateExtras).toHaveBeenCalledWith(['Beta', 'Gamma']);
        const boundNames = Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-extra-row .luker-lorebook-row__name'),
            (el) => el.textContent,
        );
        expect(boundNames).toEqual(['Beta', 'Gamma']);
        expect(ctx.dlg.querySelector('.luker-lorebook-add-select select').value).toBe('');
        expect(getAddValues()).toEqual(['', 'Delta']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('clicking Set as primary swaps extra with current primary and updates both lists without losing books', async () => {
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta', 'Gamma'],
            worldNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
        });
        await flushMicrotasks();

        const betaRow = Array.from(ctx.dlg.querySelectorAll('.luker-lorebook-extra-row'))
            .find((row) => row.dataset.worldName === 'Beta');
        expect(betaRow).not.toBeUndefined();

        betaRow.querySelector('[data-action="promote-extra"]').click();
        await flushMicrotasks();

        expect(ctx.onUpdatePrimary).toHaveBeenCalledWith('Beta');
        expect(ctx.onUpdateExtras).toHaveBeenCalledWith(['Gamma', 'Alpha']);
        expect(ctx.dlg.querySelector('select.character_world_info_selector').value).toBe('Beta');

        const nextExtras = Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-extra-row .luker-lorebook-row__name'),
            (el) => el.textContent,
        );
        expect(nextExtras).toEqual(['Gamma', 'Alpha']);

        const addValues = Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        );
        expect(addValues).toEqual(['', 'Delta']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('swap rolls back UI and skips onUpdateExtras with error toast when onUpdatePrimary returns false', async () => {
        const onUpdatePrimary = jest.fn(async () => false);
        const onUpdateExtras = jest.fn();
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta', 'Gamma'],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onUpdatePrimary,
            onUpdateExtras,
        });
        await flushMicrotasks();

        const betaRow = Array.from(ctx.dlg.querySelectorAll('.luker-lorebook-extra-row'))
            .find((row) => row.dataset.worldName === 'Beta');
        betaRow.querySelector('[data-action="promote-extra"]').click();
        await flushMicrotasks();

        expect(onUpdatePrimary).toHaveBeenCalledWith('Beta');
        expect(onUpdateExtras).not.toHaveBeenCalled();
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.dlg.querySelector('select.character_world_info_selector').value).toBe('Alpha');
        expect(Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-extra-row .luker-lorebook-row__name'),
            (el) => el.textContent,
        )).toEqual(['Beta', 'Gamma']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('swap rolls back UI and skips onUpdateExtras with error toast when onUpdatePrimary throws', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const onUpdatePrimary = jest.fn(async () => {
            throw new Error('disk write refused');
        });
        const onUpdateExtras = jest.fn();
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta'],
            worldNames: ['Alpha', 'Beta'],
            onUpdatePrimary,
            onUpdateExtras,
        });
        await flushMicrotasks();

        const betaRow = ctx.dlg.querySelector('.luker-lorebook-extra-row');
        betaRow.querySelector('[data-action="promote-extra"]').click();
        await flushMicrotasks();

        expect(onUpdatePrimary).toHaveBeenCalledWith('Beta');
        expect(onUpdateExtras).not.toHaveBeenCalled();
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error.mock.calls[0][0]).toContain('disk write refused');
        expect(ctx.dlg.querySelector('select.character_world_info_selector').value).toBe('Alpha');
        expect(Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-extra-row .luker-lorebook-row__name'),
            (el) => el.textContent,
        )).toEqual(['Beta']);
        expect(errSpy).toHaveBeenCalled();

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('+ New validates empty and case-insensitive duplicate names, creates lorebook, binds as primary, and refreshes selectors', async () => {
        let backingWorldNames = ['Alpha', 'Beta'];
        const onCreateWorld = jest.fn(async (name) => {
            backingWorldNames = [...backingWorldNames, name];
            return true;
        });
        const onRefreshWorldNames = jest.fn(() => [...backingWorldNames]);
        const onUpdatePrimary = jest.fn(async () => true);

        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta'],
            worldNames: [...backingWorldNames],
            onCreateWorld,
            onRefreshWorldNames,
            onUpdatePrimary,
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('[data-action="toggle-new-primary"]').click();
        const input = ctx.dlg.querySelector('.luker-lorebook-new-input');
        const submitBtn = ctx.dlg.querySelector('[data-action="confirm-new-primary"]');
        expect(input).not.toBeNull();

        // Empty name rejected.
        input.value = '   ';
        submitBtn.click();
        await flushMicrotasks();
        expect(onCreateWorld).not.toHaveBeenCalled();
        expect(ctx.dlg.querySelector('.luker-lorebook-new-error').hidden).toBe(false);

        // Case-insensitive duplicate rejected.
        input.value = 'alpha';
        submitBtn.click();
        await flushMicrotasks();
        expect(onCreateWorld).not.toHaveBeenCalled();
        expect(ctx.dlg.querySelector('.luker-lorebook-new-error').textContent).toContain('alpha');

        // Valid name creates, refreshes, binds primary, updates selectors, and toasts success.
        input.value = '  Gamma  ';
        submitBtn.click();
        await flushMicrotasks();

        expect(onCreateWorld).toHaveBeenCalledWith('Gamma');
        expect(onRefreshWorldNames).toHaveBeenCalledTimes(1);
        expect(onUpdatePrimary).toHaveBeenCalledWith('Gamma');
        expect(ctx.dlg.querySelector('select.character_world_info_selector').value).toBe('Gamma');
        expect(ctx.dlg.querySelector('.luker-lorebook-new-row').hidden).toBe(true);
        expect(ctx.toastr.success).toHaveBeenCalledTimes(1);

        // Old primary 'Alpha' is now available in the additional add picker, and 'Gamma' is excluded.
        const addValues = Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        );
        expect(addValues).toEqual(['', 'Alpha']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('draft creation mode (creating: true) updates create_save.world and create_save.extra_books identically to edit mode', async () => {
        const createSave = { name: 'DraftHero', world: '', extra_books: [] };
        const ctx = openDialog({
            chid: -1,
            character: createSave,
            creating: true,
            fileName: '',
            charName: 'DraftHero',
            primaryName: createSave.world,
            extraNames: [...createSave.extra_books],
            worldNames: ['Origin', 'Rules', 'Side'],
            onUpdatePrimary: async (name) => {
                createSave.world = name;
                return true;
            },
            onUpdateExtras: (next) => {
                createSave.extra_books = [...next];
            },
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        primarySelect.value = 'Origin';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(createSave.world).toBe('Origin');

        const addSelect = ctx.dlg.querySelector('.luker-lorebook-add-select select');
        addSelect.value = 'Rules';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(createSave.extra_books).toEqual(['Rules']);

        const rulesRow = ctx.dlg.querySelector('.luker-lorebook-extra-row[data-world-name="Rules"]');
        rulesRow.querySelector('[data-action="promote-extra"]').click();
        await flushMicrotasks();
        expect(createSave.world).toBe('Rules');
        expect(createSave.extra_books).toEqual(['Origin']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('clicking Open editor closes dialog before invoking onOpenEditor, and missing extras disable promote/edit', async () => {
        const order = [];
        const onOpenEditor = jest.fn((name) => {
            order.push(`open:${name}`);
            expect(document.querySelector('dialog[open]')).toBeNull();
        });
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['LostBook', 'Beta'],
            worldNames: ['Alpha', 'Beta'],
            onOpenEditor,
        });
        await flushMicrotasks();

        const lostRow = ctx.dlg.querySelector('.luker-lorebook-extra-row[data-world-name="LostBook"]');
        expect(lostRow.querySelector('.luker-lorebook-badge.is-missing')?.textContent).toBe('Missing');
        expect(lostRow.querySelector('[data-action="promote-extra"]').disabled).toBe(true);
        expect(lostRow.querySelector('[data-action="open-extra-editor"]').disabled).toBe(true);

        lostRow.querySelector('[data-action="remove-extra"]').click();
        await flushMicrotasks();
        expect(ctx.onUpdateExtras).toHaveBeenCalledWith(['Beta']);

        ctx.dlg.querySelector('[data-action="open-primary-editor"]').click();
        await ctx.done;
        order.push('done');

        expect(onOpenEditor).toHaveBeenCalledWith('Alpha');
        expect(order).toEqual(['open:Alpha', 'done']);
    });

    test('closing dialog tears down open luker-select popovers', async () => {
        const ctx = openDialog();
        await flushMicrotasks();

        ctx.dlg.querySelector('.luker-lorebook-primary-select .luker-select-trigger').click();
        expect(ctx.dlg.querySelector('.luker-select-panel')).not.toBeNull();

        await ctx.popup.completeCancelled();
        await ctx.done;

        expect(document.querySelector('.luker-select-panel')).toBeNull();
    });

    test('concurrent extra addition during swap is preserved in recomputed nextExtras', async () => {
        let resolvePrimary;
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvePrimary = resolve;
        }));
        const onUpdateExtras = jest.fn();

        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta', 'Gamma'],
            worldNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
            onUpdatePrimary,
            onUpdateExtras,
        });
        await flushMicrotasks();

        const betaRow = ctx.dlg.querySelector('.luker-lorebook-extra-row[data-world-name="Beta"]');
        betaRow.querySelector('[data-action="promote-extra"]').click();
        expect(onUpdatePrimary).toHaveBeenCalledWith('Beta');

        // User adds Delta while primary promotion is still in flight.
        const addSelect = ctx.dlg.querySelector('.luker-lorebook-add-select select');
        addSelect.value = 'Delta';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(onUpdateExtras).toHaveBeenNthCalledWith(1, ['Beta', 'Gamma', 'Delta']);

        // Primary promotion completes; swap must preserve Delta.
        resolvePrimary(true);
        await flushMicrotasks();

        expect(onUpdateExtras).toHaveBeenNthCalledWith(2, ['Gamma', 'Delta', 'Alpha']);
        expect(Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-extra-row .luker-lorebook-row__name'),
            (el) => el.textContent,
        )).toEqual(['Gamma', 'Delta', 'Alpha']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('onRefreshWorldNames rejecting after create surfaces toastr.error without unhandled rejection', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const onCreateWorld = jest.fn(async () => true);
        const onRefreshWorldNames = jest.fn(async () => {
            throw new Error('list endpoint unavailable');
        });
        const onUpdatePrimary = jest.fn(async () => true);

        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha'],
            onCreateWorld,
            onRefreshWorldNames,
            onUpdatePrimary,
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('[data-action="toggle-new-primary"]').click();
        ctx.dlg.querySelector('.luker-lorebook-new-input').value = 'Gamma';
        ctx.dlg.querySelector('[data-action="confirm-new-primary"]').click();
        await flushMicrotasks();

        expect(onCreateWorld).toHaveBeenCalledWith('Gamma');
        expect(onRefreshWorldNames).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error.mock.calls[0][0]).toContain('list endpoint unavailable');
        expect(ctx.dlg.querySelector('select.character_world_info_selector').value).toBe('Gamma');
        expect(ctx.dlg.querySelector('.luker-lorebook-badge.is-missing')).toBeNull();
        expect(errSpy).toHaveBeenCalled();

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('closing dialog while onRefreshWorldNames is pending aborts before calling onUpdatePrimary', async () => {
        let resolveRefresh;
        const onCreateWorld = jest.fn(async () => true);
        const onRefreshWorldNames = jest.fn(() => new Promise((resolve) => {
            resolveRefresh = resolve;
        }));
        const onUpdatePrimary = jest.fn(async () => true);

        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha'],
            onCreateWorld,
            onRefreshWorldNames,
            onUpdatePrimary,
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('[data-action="toggle-new-primary"]').click();
        ctx.dlg.querySelector('.luker-lorebook-new-input').value = 'Gamma';
        ctx.dlg.querySelector('[data-action="confirm-new-primary"]').click();
        await flushMicrotasks();

        expect(onCreateWorld).toHaveBeenCalledWith('Gamma');
        expect(onRefreshWorldNames).toHaveBeenCalledTimes(1);

        await ctx.popup.completeCancelled();
        await ctx.done;

        resolveRefresh(['Alpha', 'Gamma']);
        await flushMicrotasks();

        expect(onUpdatePrimary).not.toHaveBeenCalled();
    });

    test('refused later primary change reverts to the earlier acknowledged binding while overlapping', async () => {
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha', 'Beta'],
            onUpdatePrimary,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        // Intent 1: Beta (will succeed after intent 2 starts).
        primarySelect.value = 'Beta';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        // Intent 2: '' (will fail after intent 1 is acknowledged).
        primarySelect.value = '';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        resolvers[0](true);
        await flushMicrotasks();
        // Visible intent remains '' until intent 2 settles.
        expect(primarySelect.value).toBe('');

        resolvers[1](false);
        await flushMicrotasks();
        // Failure reverts to Beta (acknowledged by intent 1), not stale Alpha.
        expect(primarySelect.value).toBe('Beta');
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('failed earlier primary change cannot revert a newer pending retry', async () => {
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha', 'Beta'],
            onUpdatePrimary,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        primarySelect.value = 'Beta';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        resolvers[0](false);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Beta');
        expect(ctx.toastr.error).toHaveBeenCalledTimes(0);

        resolvers[1](true);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Beta');

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('refused later primary change syncs from getPrimaryName when superseded save returned false', async () => {
        let acknowledged = 'Alpha';
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const ctx = openDialog({
            primaryName: acknowledged,
            getPrimaryName: () => acknowledged,
            extraNames: [],
            worldNames: ['Alpha', 'Beta'],
            onUpdatePrimary,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        primarySelect.value = 'Beta';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        primarySelect.value = '';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        // Superseded op writes acknowledged card data to Beta yet returns false.
        acknowledged = 'Beta';
        resolvers[0](false);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('');

        resolvers[1](false);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Beta');
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('late-settling primary write after a failed newer intent syncs primary and add-additional controls', async () => {
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onUpdatePrimary,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        const getAddValues = () => Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        );

        // Intent 1: Beta (remains pending).
        primarySelect.value = 'Beta';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        // Intent 2: '' (rejects first, reverting UI to Alpha).
        primarySelect.value = '';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        resolvers[1](false);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Alpha');
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(getAddValues()).toEqual(['', 'Beta', 'Gamma']);

        // Intent 1 now resolves true with no newer pending primary write.
        resolvers[0](true);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Beta');
        expect(getAddValues()).toEqual(['', 'Alpha', 'Gamma']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('earlier acknowledged primary write waits while newer intent is pending, then newer failure reverts to it', async () => {
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: [],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onUpdatePrimary,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        const getAddValues = () => Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        );

        // Intent 1: Beta (resolves first while Intent 2 is still pending).
        primarySelect.value = 'Beta';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        // Intent 2: Gamma (still pending, then fails).
        primarySelect.value = 'Gamma';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        resolvers[0](true);
        await flushMicrotasks();
        // Dialog keeps showing Intent 2 optimistically while Intent 2 is pending.
        expect(primarySelect.value).toBe('Gamma');

        resolvers[1](false);
        await flushMicrotasks();
        // Intent 2 rejects and reverts to acknowledged Beta, updating add dropdown too.
        expect(primarySelect.value).toBe('Beta');
        expect(getAddValues()).toEqual(['', 'Alpha', 'Gamma']);
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('superseded promote skips onUpdateExtras with stale prevPrimary and syncs late acknowledged primary', async () => {
        const resolvers = [];
        const onUpdatePrimary = jest.fn(() => new Promise((resolve) => {
            resolvers.push(resolve);
        }));
        const onUpdateExtras = jest.fn();
        const ctx = openDialog({
            primaryName: 'Alpha',
            extraNames: ['Beta'],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onUpdatePrimary,
            onUpdateExtras,
        });
        await flushMicrotasks();

        const primarySelect = ctx.dlg.querySelector('select.character_world_info_selector');
        const betaRow = ctx.dlg.querySelector('.luker-lorebook-extra-row[data-world-name="Beta"]');
        betaRow.querySelector('[data-action="promote-extra"]').click();

        // A newer primary change supersedes before Beta promotion settles.
        primarySelect.value = 'Gamma';
        primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        // Newer Gamma write fails first.
        resolvers[1](false);
        await flushMicrotasks();
        expect(primarySelect.value).toBe('Alpha');

        // Earlier Beta promotion resolves true: must NOT overwrite extras with stale prevPrimary,
        // and must sync UI to Beta since no newer primary write is pending.
        resolvers[0](true);
        await flushMicrotasks();
        expect(onUpdateExtras).not.toHaveBeenCalled();
        expect(primarySelect.value).toBe('Beta');
        expect(Array.from(
            ctx.dlg.querySelectorAll('.luker-lorebook-add-select select option'),
            (opt) => opt.value,
        )).toEqual(['', 'Alpha', 'Gamma']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });
});

describe('openChatLorebookDialog', () => {
    const openPopups = [];

    afterEach(async () => {
        while (openPopups.length > 0) {
            const p = openPopups.pop();
            await p.completeCancelled();
        }
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    function openDialog(overrides = {}) {
        const toastr = overrides.toastr ?? createToastrMock();
        const Popup = createTestPopupClass(openPopups);
        const onChangeSelection = overrides.onChangeSelection ?? jest.fn(async () => {});
        const onOpenEditor = overrides.onOpenEditor ?? jest.fn();

        const done = openChatLorebookDialog({
            chatId: 'Chat 2026-12-20',
            selectedNames: ['Beta', 'LostBook'],
            worldNames: ['Alpha', 'Beta', 'Gamma', 'Delta'],
            onChangeSelection,
            onOpenEditor,
            translate: (s) => s,
            Popup,
            POPUP_TYPE,
            toastr,
            ...overrides,
        });

        const popup = openPopups[openPopups.length - 1];
        return {
            done,
            popup,
            dlg: popup.dlg,
            toastr,
            onChangeSelection,
            onOpenEditor,
        };
    }

    test('filters already-selected books from add picker, marks missing rows, appends on select, and resets picker', async () => {
        const ctx = openDialog();
        await flushMicrotasks();

        const addWrapper = ctx.dlg.querySelector('.luker-chat-lorebook-add-select.luker-select');
        expect(addWrapper).not.toBeNull();
        const addSelect = addWrapper.querySelector('select.chat_world_info_selector');
        expect(addSelect).not.toBeNull();
        expect(addSelect.multiple).toBe(false);

        const getAddValues = () => Array.from(addSelect.options, (opt) => opt.value);
        expect(getAddValues()).toEqual(['', 'Alpha', 'Gamma', 'Delta']);

        // Bound list shows Beta and LostBook (marked missing with disabled editor button).
        const rows = Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'));
        expect(rows.map((r) => r.dataset.worldName)).toEqual(['Beta', 'LostBook']);
        const betaRow = rows[0];
        const lostRow = rows[1];
        expect(betaRow.querySelector('.luker-lorebook-badge.is-missing')).toBeNull();
        expect(betaRow.querySelector('[data-action="open-chat-editor"]').disabled).toBe(false);
        expect(lostRow.querySelector('.luker-lorebook-badge.is-missing')?.textContent).toBe('Missing');
        expect(lostRow.querySelector('[data-action="open-chat-editor"]').disabled).toBe(true);

        // Selecting Alpha appends immediately, persists, resets picker, and removes Alpha from add choices.
        addSelect.value = 'Alpha';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(ctx.onChangeSelection).toHaveBeenCalledWith(['Beta', 'LostBook', 'Alpha']);
        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Beta', 'LostBook', 'Alpha']);
        expect(addSelect.value).toBe('');
        expect(getAddValues()).toEqual(['', 'Gamma', 'Delta']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('removes bound books including missing entries and renders empty state when none remain', async () => {
        const ctx = openDialog({
            selectedNames: ['Beta', 'LostBook'],
            worldNames: ['Alpha', 'Beta'],
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="LostBook"] [data-action="remove-chat-lorebook"]').click();
        await flushMicrotasks();
        expect(ctx.onChangeSelection).toHaveBeenNthCalledWith(1, ['Beta']);
        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Beta']);

        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="Beta"] [data-action="remove-chat-lorebook"]').click();
        await flushMicrotasks();
        expect(ctx.onChangeSelection).toHaveBeenNthCalledWith(2, []);
        expect(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row')).toHaveLength(0);
        expect(ctx.dlg.querySelector('.luker-lorebook-empty')).not.toBeNull();
        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-add-select select option'), (o) => o.value))
            .toEqual(['', 'Alpha', 'Beta']);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('clicking Open editor closes chat dialog before invoking onOpenEditor', async () => {
        const order = [];
        const onOpenEditor = jest.fn((name) => {
            order.push(`open:${name}`);
            expect(document.querySelector('dialog[open]')).toBeNull();
        });
        const ctx = openDialog({
            selectedNames: ['Beta'],
            worldNames: ['Alpha', 'Beta'],
            onOpenEditor,
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="Beta"] [data-action="open-chat-editor"]').click();
        await ctx.done;
        order.push('done');

        expect(onOpenEditor).toHaveBeenCalledWith('Beta');
        expect(order).toEqual(['open:Beta', 'done']);
    });

    test('rolls back list, resets add picker, and shows error toast when onChangeSelection rejects', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const onChangeSelection = jest.fn(async () => {
            throw new Error('metadata write failed');
        });
        const ctx = openDialog({
            selectedNames: ['Beta'],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
        });
        await flushMicrotasks();

        const addSelect = ctx.dlg.querySelector('.luker-chat-lorebook-add-select select');
        addSelect.value = 'Gamma';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error.mock.calls[0][0]).toContain('metadata write failed');
        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Beta']);
        expect(addSelect.value).toBe('');

        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="Beta"] [data-action="remove-chat-lorebook"]').click();
        await flushMicrotasks();

        expect(ctx.toastr.error).toHaveBeenCalledTimes(2);
        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Beta']);
        expect(errSpy).toHaveBeenCalled();

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('enhances identically on mobile viewport without falling back to native multiple select', async () => {
        const originalInnerWidth = window.innerWidth;
        Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
        try {
            const ctx = openDialog({
                selectedNames: ['Alpha'],
                worldNames: ['Alpha', 'Beta', 'Gamma'],
            });
            await flushMicrotasks();

            const wrapper = ctx.dlg.querySelector('.luker-chat-lorebook-add-select.luker-select');
            expect(wrapper).not.toBeNull();
            expect(wrapper.querySelector('select').multiple).toBe(false);
            wrapper.querySelector('.luker-select-trigger').click();
            expect(ctx.dlg.querySelector('.luker-select-search__input')).not.toBeNull();

            await ctx.popup.completeCancelled();
            await ctx.done;
            expect(document.querySelector('.luker-select-panel')).toBeNull();
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth });
        }
    });

    test('adopts canonical array returned by onChangeSelection and guards stale/closed awaits', async () => {
        let resolveFirst;
        let callCount = 0;
        const onChangeSelection = jest.fn((next) => {
            callCount += 1;
            if (callCount === 1) {
                return Promise.resolve(next.filter((name) => name !== 'LostBook'));
            }
            return new Promise((resolve) => {
                resolveFirst = resolve;
            });
        });

        const ctx = openDialog({
            selectedNames: ['LostBook', 'Beta'],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
        });
        await flushMicrotasks();

        const addSelect = ctx.dlg.querySelector('.luker-chat-lorebook-add-select select');
        addSelect.value = 'Alpha';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Beta', 'Alpha']);

        // Close while a second save is pending; resolving after close must not throw or touch detached DOM.
        addSelect.value = 'Gamma';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(onChangeSelection).toHaveBeenCalledTimes(2);
        await ctx.popup.completeCancelled();
        await ctx.done;

        resolveFirst(['Beta', 'Alpha', 'Gamma']);
        await flushMicrotasks();
        expect(document.querySelector('.luker-select-panel')).toBeNull();
    });

    test('serializes rapid add mutations so concurrent edits compute from latest selection and recover from rejections', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const resolvers = [];
        const onChangeSelection = jest.fn((next) => new Promise((resolve, reject) => {
            resolvers.push({ next, resolve, reject });
        }));

        const ctx = openDialog({
            selectedNames: [],
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
        });
        await flushMicrotasks();

        const addSelect = ctx.dlg.querySelector('.luker-chat-lorebook-add-select select');

        // Rapidly pick Alpha and Gamma while Alpha's save is still pending.
        addSelect.value = 'Alpha';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        addSelect.value = 'Gamma';
        addSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(onChangeSelection).toHaveBeenCalledTimes(1);
        expect(onChangeSelection).toHaveBeenNthCalledWith(1, ['Alpha']);

        // Resolving Alpha lets Gamma run against ['Alpha'] instead of stale [].
        resolvers[0].resolve();
        await flushMicrotasks();

        expect(onChangeSelection).toHaveBeenCalledTimes(2);
        expect(onChangeSelection).toHaveBeenNthCalledWith(2, ['Alpha', 'Gamma']);

        resolvers[1].resolve();
        await flushMicrotasks();

        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Alpha', 'Gamma']);
        expect(addSelect.value).toBe('');

        // Now queue Remove Alpha (rejects) followed by Remove Gamma (succeeds against ['Alpha', 'Gamma']).
        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="Alpha"] [data-action="remove-chat-lorebook"]').click();
        ctx.dlg.querySelector('.luker-chat-lorebook-row[data-world-name="Gamma"] [data-action="remove-chat-lorebook"]').click();
        await flushMicrotasks();

        expect(onChangeSelection).toHaveBeenCalledTimes(3);
        expect(onChangeSelection).toHaveBeenNthCalledWith(3, ['Gamma']);

        resolvers[2].reject(new Error('transient save failure'));
        await flushMicrotasks();

        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error.mock.calls[0][0]).toContain('transient save failure');
        expect(onChangeSelection).toHaveBeenCalledTimes(4);
        expect(onChangeSelection).toHaveBeenNthCalledWith(4, ['Alpha']);

        resolvers[3].resolve();
        await flushMicrotasks();

        expect(Array.from(ctx.dlg.querySelectorAll('.luker-chat-lorebook-row'), (r) => r.dataset.worldName))
            .toEqual(['Alpha']);
        expect(errSpy).toHaveBeenCalled();

        await ctx.popup.completeCancelled();
        await ctx.done;
    });
});

describe('openPersonaLorebookDialog', () => {
    const openPopups = [];

    afterEach(async () => {
        while (openPopups.length > 0) {
            const p = openPopups.pop();
            await p.completeCancelled();
        }
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    function openDialog(overrides = {}) {
        const toastr = overrides.toastr ?? createToastrMock();
        const Popup = createTestPopupClass(openPopups);
        const onChangeSelection = overrides.onChangeSelection ?? jest.fn(async () => {});
        const onOpenEditor = overrides.onOpenEditor ?? jest.fn();

        const done = openPersonaLorebookDialog({
            personaName: 'Avery',
            selectedName: 'Alpha',
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
            onOpenEditor,
            translate: (s) => s,
            Popup,
            POPUP_TYPE,
            toastr,
            ...overrides,
        });

        const popup = openPopups[openPopups.length - 1];
        return {
            done,
            popup,
            dlg: popup.dlg,
            toastr,
            onChangeSelection,
            onOpenEditor,
        };
    }

    test('renders searchable single luker-select with allowClear, missing badge, and correct button enablement', async () => {
        const ctx = openDialog({
            selectedName: 'GoneBook',
            worldNames: ['Alpha', 'Beta'],
        });
        await flushMicrotasks();

        const wrapper = ctx.dlg.querySelector('.luker-persona-lorebook-select.luker-select');
        expect(wrapper).not.toBeNull();
        const select = wrapper.querySelector('select.persona_world_info_selector');
        expect(select).not.toBeNull();
        expect(select.value).toBe('GoneBook');

        expect(wrapper.querySelector('.luker-lorebook-badge.is-missing')?.textContent).toBe('Missing');
        const clearBtn = wrapper.querySelector('.luker-select-clear');
        expect(clearBtn).not.toBeNull();
        expect(clearBtn.hidden).toBe(false);

        wrapper.querySelector('.luker-select-trigger').click();
        expect(ctx.dlg.querySelector('.luker-select-search__input')).not.toBeNull();

        const openBtn = ctx.dlg.querySelector('[data-action="open-persona-editor"]');
        const unbindBtn = ctx.dlg.querySelector('[data-action="unbind-persona-lorebook"]');
        expect(openBtn.disabled).toBe(true);
        expect(unbindBtn.disabled).toBe(false);

        // Selecting a valid lorebook clears missing badge and enables Open editor.
        select.value = 'Beta';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        expect(ctx.onChangeSelection).toHaveBeenCalledWith('Beta');
        expect(wrapper.querySelector('.luker-lorebook-badge.is-missing')).toBeNull();
        expect(openBtn.disabled).toBe(false);
        expect(unbindBtn.disabled).toBe(false);

        // Clicking Unbind clears selection and disables both buttons.
        unbindBtn.click();
        await flushMicrotasks();

        expect(ctx.onChangeSelection).toHaveBeenLastCalledWith('');
        expect(select.value).toBe('');
        expect(openBtn.disabled).toBe(true);
        expect(unbindBtn.disabled).toBe(true);

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('clicking Open editor closes persona dialog before invoking onOpenEditor', async () => {
        const order = [];
        const onOpenEditor = jest.fn((name) => {
            order.push(`open:${name}`);
            expect(document.querySelector('dialog[open]')).toBeNull();
        });
        const ctx = openDialog({
            selectedName: 'Alpha',
            worldNames: ['Alpha', 'Beta'],
            onOpenEditor,
        });
        await flushMicrotasks();

        ctx.dlg.querySelector('[data-action="open-persona-editor"]').click();
        await ctx.done;
        order.push('done');

        expect(onOpenEditor).toHaveBeenCalledWith('Alpha');
        expect(order).toEqual(['open:Alpha', 'done']);
    });

    test('serializes rapid persona selections so a failing follow-up preserves the preceding committed book', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const resolvers = [];
        const onChangeSelection = jest.fn((nextName) => new Promise((resolve, reject) => {
            resolvers.push({ nextName, resolve, reject });
        }));

        const ctx = openDialog({
            selectedName: 'Alpha',
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
        });
        await flushMicrotasks();

        const select = ctx.dlg.querySelector('select.persona_world_info_selector');

        // Rapidly select Beta, then Gamma before Beta finishes saving.
        select.value = 'Beta';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'Gamma';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        // Serialized queue only starts Gamma after Beta settles.
        expect(onChangeSelection).toHaveBeenCalledTimes(1);
        expect(onChangeSelection).toHaveBeenNthCalledWith(1, 'Beta');

        resolvers[0].resolve();
        await flushMicrotasks();
        expect(onChangeSelection).toHaveBeenCalledTimes(2);
        expect(onChangeSelection).toHaveBeenNthCalledWith(2, 'Gamma');
        expect(select.value).toBe('Beta');

        // Gamma rejects: UI and state remain on Beta (not stale Alpha).
        resolvers[1].reject(new Error('dedicated save failed'));
        await flushMicrotasks();

        expect(select.value).toBe('Beta');
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(ctx.toastr.error.mock.calls[0][0]).toContain('dedicated save failed');
        expect(errSpy).toHaveBeenCalled();

        await ctx.popup.completeCancelled();
        await ctx.done;
    });

    test('serialized queue recovers from a failed selection and drops queued saves after close', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const resolvers = [];
        const onChangeSelection = jest.fn((nextName) => new Promise((resolve, reject) => {
            resolvers.push({ nextName, resolve, reject });
        }));

        const ctx = openDialog({
            selectedName: 'Alpha',
            worldNames: ['Alpha', 'Beta', 'Gamma'],
            onChangeSelection,
        });
        await flushMicrotasks();

        const select = ctx.dlg.querySelector('select.persona_world_info_selector');
        select.value = 'Beta';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'Gamma';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();

        resolvers[0].reject(new Error('first failed'));
        await flushMicrotasks();
        expect(ctx.toastr.error).toHaveBeenCalledTimes(1);
        expect(onChangeSelection).toHaveBeenCalledTimes(2);
        expect(onChangeSelection).toHaveBeenNthCalledWith(2, 'Gamma');

        resolvers[1].resolve();
        await flushMicrotasks();
        expect(select.value).toBe('Gamma');

        // Queue another change, close before it resolves, ensure subsequent queued edit never runs.
        select.value = 'Alpha';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.value = 'Beta';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await flushMicrotasks();
        expect(onChangeSelection).toHaveBeenCalledTimes(3);

        await ctx.popup.completeCancelled();
        await ctx.done;

        resolvers[2].resolve();
        await flushMicrotasks();
        expect(onChangeSelection).toHaveBeenCalledTimes(3);
        expect(errSpy).toHaveBeenCalled();
    });

    test('closing persona dialog tears down open luker-select popovers', async () => {
        const ctx = openDialog();
        await flushMicrotasks();

        ctx.dlg.querySelector('.luker-persona-lorebook-select .luker-select-trigger').click();
        expect(ctx.dlg.querySelector('.luker-select-panel')).not.toBeNull();

        await ctx.popup.completeCancelled();
        await ctx.done;

        expect(document.querySelector('.luker-select-panel')).toBeNull();
    });
});
