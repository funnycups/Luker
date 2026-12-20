// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Character, chat, and persona lorebook binding dialogs.
 *
 * Uses zero-jQuery DOM construction with `luker-select` controls and delegates
 * all persistence and editor navigation to caller-provided callbacks so every
 * binding surface shares one code path and consistent desktop/mobile UX.
 */

import { h, clear } from '../lens-shared/util.js';
import { sharedIcon } from '../lens-shared/ui.js';
import { createLukerSelect, destroyLukerSelectsIn } from '../lens-shared/select.js';

const CHARACTER_DIALOG_ID = 'luker_character_lorebook_dialog';
const CHAT_DIALOG_ID = 'luker_chat_lorebook_dialog';
const PERSONA_DIALOG_ID = 'luker_persona_lorebook_dialog';

function dedupeNames(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const name = String(raw ?? '');
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

function formatMessage(template, ...values) {
    return String(template ?? '').replace(/\$\{(\d+)\}/g, (_, index) => String(values[Number(index)] ?? ''));
}

function buildErrorDetail(err) {
    return String(err?.message || err || '').trim();
}

function renderLorebookOption(item, isMissing, tr, isSelection = false) {
    const val = String(item?.value ?? '');
    if (!val) {
        return h('span', {
            class: isSelection ? 'luker-lorebook-option is-empty' : 'luker-lorebook-option',
            text: tr('None'),
        });
    }
    return h('span', { class: isMissing ? 'luker-lorebook-option is-missing' : 'luker-lorebook-option' },
        h('span', { class: 'luker-lorebook-option__name', text: val }),
        isMissing ? h('span', { class: 'luker-lorebook-badge is-missing', text: tr('Missing') }) : null,
    );
}

function buildSingleWorldModel(worldNames, knownSet, activeValue, tr) {
    const active = String(activeValue ?? '');
    const ungrouped = [{ value: '', label: tr('None') }];
    if (active && !knownSet.has(active)) {
        ungrouped.push({
            value: active,
            label: `${active} — ${tr('Missing')}`,
        });
    }
    for (const name of worldNames) {
        ungrouped.push({ value: name, label: name });
    }
    return {
        pinned: [],
        ungrouped,
        groups: [],
        flatOptions: ungrouped,
        ancestorGroupIdsByValue: new Map(),
    };
}

function buildExcludedWorldModel(worldNames, excludedSet, placeholderLabel) {
    const ungrouped = [{ value: '', label: placeholderLabel }];
    for (const name of worldNames) {
        if (excludedSet.has(name)) continue;
        ungrouped.push({ value: name, label: name });
    }
    return {
        pinned: [],
        ungrouped,
        groups: [],
        flatOptions: ungrouped,
        ancestorGroupIdsByValue: new Map(),
    };
}

/**
 * Compute the next primary and additional lorebook lists when promoting an
 * additional lorebook to primary.
 *
 * When `currentPrimary` is non-empty and differs from `targetExtra`, the
 * previous primary is demoted into `nextExtras` so no binding is lost.
 *
 * @param {string} currentPrimary
 * @param {string} targetExtra
 * @param {string[]} currentExtras
 * @returns {{ nextPrimary: string, nextExtras: string[] }}
 */
export function computePrimarySwap(currentPrimary, targetExtra, currentExtras) {
    const primary = String(currentPrimary ?? '');
    const target = String(targetExtra ?? '').trim();
    const extras = dedupeNames(currentExtras);

    if (!target) {
        return {
            nextPrimary: primary,
            nextExtras: extras,
        };
    }

    const nextExtras = extras.filter((name) => name !== target);
    if (primary && primary !== target && !nextExtras.includes(primary)) {
        nextExtras.push(primary);
    }

    return {
        nextPrimary: target,
        nextExtras,
    };
}

/**
 * Open the character primary and additional lorebook binding dialog.
 *
 * @param {{
 *   chid?: number,
 *   character?: object,
 *   creating?: boolean,
 *   fileName?: string,
 *   charName?: string,
 *   primaryName?: string,
 *   getPrimaryName?: () => string,
 *   extraNames?: string[],
 *   worldNames?: string[],
 *   onUpdatePrimary: (name: string) => Promise<boolean> | boolean,
 *   onUpdateExtras: (nextList: string[]) => Promise<void> | void,
 *   onCreateWorld?: (name: string) => Promise<boolean> | boolean,
 *   onOpenEditor?: (name: string) => Promise<void> | void,
 *   onRefreshWorldNames?: () => Promise<string[]> | string[],
 *   translate?: (key: string) => string,
 *   Popup: Function,
 *   POPUP_TYPE: Record<string, number>,
 *   toastr: { error: Function, success?: Function, info?: Function, warning?: Function },
 * }} options
 * @returns {Promise<void>}
 */
export async function openCharacterLorebookDialog({
    charName = '',
    primaryName = '',
    getPrimaryName = null,
    extraNames = [],
    worldNames = [],
    onUpdatePrimary,
    onUpdateExtras,
    onCreateWorld,
    onOpenEditor,
    onRefreshWorldNames,
    translate,
    Popup,
    POPUP_TYPE,
    toastr,
}) {
    const tr = typeof translate === 'function' ? (key) => String(translate(key) ?? key) : (key) => String(key ?? '');
    const displayCharName = String(charName || '').trim() || 'Nameless';

    let currentWorldNames = dedupeNames(worldNames);
    let currentPrimary = String(primaryName ?? '');
    let currentExtras = dedupeNames(extraNames);
    let primarySeq = 0;
    let lastAckPrimarySeq = 0;
    const pendingPrimarySeqs = new Set();
    let pendingEditorWorld = '';
    let creatingWorld = false;
    let destroyed = false;

    const getWorldNameSet = () => new Set(currentWorldNames);
    const isExistingWorld = (name) => Boolean(name) && getWorldNameSet().has(name);

    const reportPrimaryFailure = (err = null) => {
        const detail = err ? buildErrorDetail(err) : '';
        const message = detail
            ? formatMessage(tr('The character world book binding could not be confirmed: ${0}'), detail)
            : tr('The character world book binding could not be confirmed.');
        toastr?.error?.(message);
    };

    const reportExtrasFailure = (err) => {
        const detail = buildErrorDetail(err);
        toastr?.error?.(formatMessage(tr('Failed to update additional lorebooks: ${0}'), detail));
    };

    const buildPrimaryModel = (selectedValue) => {
        const active = selectedValue !== undefined ? String(selectedValue ?? '') : currentPrimary;
        return buildSingleWorldModel(currentWorldNames, getWorldNameSet(), active, tr);
    };

    const buildAddModel = () => {
        const excluded = new Set(currentExtras);
        if (currentPrimary) excluded.add(currentPrimary);
        return buildExcludedWorldModel(currentWorldNames, excluded, tr('Search and add an additional lorebook…'));
    };

    const root = h('div', { id: CHARACTER_DIALOG_ID, class: 'luker-lorebook-dialog luker-character-lorebook-dialog' });

    const heading = h('h3', {
        class: 'luker-lorebook-heading',
        text: formatMessage(tr('Lorebooks for ${0}'), displayCharName),
    });

    // --- Primary Lorebook section ---
    const primaryControl = createLukerSelect({
        resolveModel: (val) => buildPrimaryModel(val),
        syncBackingOptions: true,
        value: currentPrimary,
        searchable: true,
        allowClear: true,
        placeholder: tr('None'),
        searchPlaceholder: tr('Search lorebooks…'),
        emptyText: tr('No matching lorebooks.'),
        ariaLabel: tr('Primary Lorebook'),
        selectClassName: 'character_world_info_selector',
        className: 'luker-lorebook-primary-select',
        translate: tr,
        renderOption: (item) => {
            const val = String(item?.value ?? '');
            return renderLorebookOption(item, Boolean(val && !isExistingWorld(val)), tr, false);
        },
        renderSelection: (item) => {
            const val = String(item?.value ?? '');
            return renderLorebookOption(item, Boolean(val && !isExistingWorld(val)), tr, true);
        },
        onChange: (nextVal) => {
            void handlePrimaryChange(String(nextVal ?? ''));
        },
    });

    const openPrimaryBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'open-primary-editor' },
        title: tr('Open editor'),
        onClick: () => {
            void requestOpenEditor(currentPrimary);
        },
    },
    sharedIcon('externalLink', { size: 14 }),
    h('span', { text: tr('Open editor') }));

    const newPrimaryBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'toggle-new-primary' },
        title: tr('New'),
        onClick: () => {
            if (newRow.hidden) {
                openNewPrimaryRow();
            } else {
                closeNewPrimaryRow();
            }
        },
    },
    sharedIcon('plus', { size: 14 }),
    h('span', { text: tr('New') }));

    const unbindPrimaryBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'unbind-primary' },
        title: tr('Unbind'),
        onClick: () => {
            if (!currentPrimary) return;
            void handlePrimaryChange('');
        },
    },
    sharedIcon('x', { size: 14 }),
    h('span', { text: tr('Unbind') }));

    const primaryMissingNote = h('div', {
        class: 'luker-lorebook-missing-note',
        hidden: true,
    },
    sharedIcon('alert', { size: 14 }),
    h('span', { text: tr('Primary lorebook is missing on disk.') }));

    const newInput = h('input', {
        type: 'text',
        class: 'text_pole luker-lorebook-new-input',
        placeholder: tr('New lorebook name'),
        'aria-label': tr('Lorebook name'),
        onInput: () => {
            clearNewError();
        },
        onKeydown: (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                void handleCreatePrimary();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeNewPrimaryRow();
                newPrimaryBtn.focus();
            }
        },
    });

    const newConfirmBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn luker-lorebook-btn--primary',
        dataset: { action: 'confirm-new-primary' },
        text: tr('Create'),
        onClick: () => {
            void handleCreatePrimary();
        },
    });

    const newCancelBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'cancel-new-primary' },
        text: tr('Cancel'),
        onClick: () => {
            closeNewPrimaryRow();
            newPrimaryBtn.focus();
        },
    });

    const newErrorEl = h('div', {
        class: 'luker-lorebook-new-error',
        role: 'alert',
        hidden: true,
    });

    const newRow = h('div', { class: 'luker-lorebook-new-row', hidden: true },
        h('div', { class: 'luker-lorebook-new-controls' }, newInput, newConfirmBtn, newCancelBtn),
        newErrorEl,
    );

    const primarySection = h('section', { class: 'luker-lorebook-section' },
        h('div', { class: 'luker-lorebook-section__header' },
            h('h4', { class: 'luker-lorebook-section__title', text: tr('Primary Lorebook') }),
            h('p', {
                class: 'luker-lorebook-section__desc',
                text: tr('Bound lorebooks are embedded on character export and combined with global, additional, and chat lorebooks.'),
            }),
        ),
        h('div', { class: 'luker-lorebook-primary-row' },
            primaryControl,
            h('div', { class: 'luker-lorebook-primary-actions' },
                openPrimaryBtn,
                newPrimaryBtn,
                unbindPrimaryBtn,
            ),
        ),
        primaryMissingNote,
        newRow,
    );

    // --- Additional Lorebooks section ---
    const addControl = createLukerSelect({
        resolveModel: () => buildAddModel(),
        syncBackingOptions: true,
        value: '',
        searchable: true,
        allowClear: false,
        placeholder: tr('Search and add an additional lorebook…'),
        searchPlaceholder: tr('Search lorebooks…'),
        emptyText: tr('No matching lorebooks.'),
        ariaLabel: tr('Additional Lorebooks'),
        selectClassName: 'character_extra_world_info_selector',
        className: 'luker-lorebook-add-select',
        translate: tr,
        renderSelection: (item) => h('span', {
            class: 'luker-lorebook-option is-empty',
            text: String(item?.label || tr('Search and add an additional lorebook…')),
        }),
        onChange: (nextVal) => {
            void handleAddExtra(String(nextVal ?? ''));
        },
    });

    const extrasListEl = h('div', { class: 'luker-lorebook-rows', role: 'list' });

    const extrasSection = h('section', { class: 'luker-lorebook-section' },
        h('div', { class: 'luker-lorebook-section__header' },
            h('h4', { class: 'luker-lorebook-section__title', text: tr('Additional Lorebooks') }),
            h('p', {
                class: 'luker-lorebook-section__desc',
                text: tr('Additional lorebooks are not embedded on character export.'),
            }),
        ),
        h('div', { class: 'luker-lorebook-add-row' }, addControl),
        extrasListEl,
    );

    root.appendChild(heading);
    root.appendChild(primarySection);
    root.appendChild(extrasSection);

    function showNewError(message) {
        newErrorEl.textContent = message;
        newErrorEl.hidden = false;
        newInput.setAttribute('aria-invalid', 'true');
    }

    function clearNewError() {
        newErrorEl.textContent = '';
        newErrorEl.hidden = true;
        newInput.removeAttribute('aria-invalid');
    }

    function openNewPrimaryRow() {
        clearNewError();
        newInput.value = '';
        newRow.hidden = false;
        newInput.focus();
    }

    function closeNewPrimaryRow() {
        clearNewError();
        newInput.value = '';
        newRow.hidden = true;
    }

    function syncPrimaryControls() {
        primaryControl.sync(currentPrimary);
        const hasPrimary = Boolean(currentPrimary);
        const primaryExists = isExistingWorld(currentPrimary);
        openPrimaryBtn.disabled = !primaryExists;
        unbindPrimaryBtn.disabled = !hasPrimary;
        primaryMissingNote.hidden = !(hasPrimary && !primaryExists);
    }

    function renderExtrasList() {
        clear(extrasListEl);
        if (currentExtras.length === 0) {
            extrasListEl.appendChild(h('div', {
                class: 'luker-lorebook-empty',
                text: tr('No additional lorebooks bound.'),
            }));
            return;
        }

        const known = getWorldNameSet();
        for (const name of currentExtras) {
            const missing = !known.has(name);
            const row = h('div', {
                class: missing ? 'luker-lorebook-row luker-lorebook-extra-row is-missing' : 'luker-lorebook-row luker-lorebook-extra-row',
                role: 'listitem',
                dataset: { worldName: name },
            },
            h('div', { class: 'luker-lorebook-row__info' },
                h('span', { class: 'luker-lorebook-row__name', text: name, title: name }),
                missing
                    ? h('span', {
                        class: 'luker-lorebook-badge is-missing',
                        title: tr('Lorebook file is missing on disk.'),
                        text: tr('Missing'),
                    })
                    : null,
            ),
            h('div', { class: 'luker-lorebook-row__actions' },
                h('button', {
                    type: 'button',
                    class: 'menu_button luker-lorebook-btn',
                    dataset: { action: 'promote-extra' },
                    disabled: missing,
                    title: tr('Set as primary'),
                    onClick: () => {
                        void handlePromoteExtra(name);
                    },
                },
                sharedIcon('arrowUp', { size: 13 }),
                h('span', { text: tr('Set as primary') })),
                h('button', {
                    type: 'button',
                    class: 'menu_button luker-lorebook-btn',
                    dataset: { action: 'open-extra-editor' },
                    disabled: missing,
                    title: tr('Open editor'),
                    onClick: () => {
                        void requestOpenEditor(name);
                    },
                },
                sharedIcon('externalLink', { size: 13 }),
                h('span', { text: tr('Open editor') })),
                h('button', {
                    type: 'button',
                    class: 'menu_button luker-lorebook-btn luker-lorebook-btn--danger',
                    dataset: { action: 'remove-extra' },
                    title: tr('Remove'),
                    onClick: () => {
                        void handleRemoveExtra(name);
                    },
                },
                sharedIcon('trash', { size: 13 }),
                h('span', { text: tr('Remove') })),
            ));
            extrasListEl.appendChild(row);
        }
    }

    function syncAddControl() {
        addControl.sync('');
    }

    function syncAll() {
        if (destroyed) return;
        syncPrimaryControls();
        renderExtrasList();
        syncAddControl();
    }

    const syncAcknowledgedPrimary = () => {
        if (typeof getPrimaryName === 'function') {
            currentPrimary = String(getPrimaryName() ?? '');
        }
    };

    const hasNewerPendingPrimary = (seq) => {
        for (const pendingSeq of pendingPrimarySeqs) {
            if (pendingSeq > seq) return true;
        }
        return false;
    };

    async function handlePrimaryChange(nextName) {
        const seq = ++primarySeq;
        pendingPrimarySeqs.add(seq);
        let saved = false;
        let caughtError = null;
        try {
            saved = await onUpdatePrimary(nextName);
        } catch (err) {
            caughtError = err;
            console.error('Failed to save character primary lorebook binding', err);
        } finally {
            pendingPrimarySeqs.delete(seq);
        }
        if (destroyed) return;
        const acknowledged = saved !== false && !caughtError && seq > lastAckPrimarySeq;
        if (acknowledged) {
            lastAckPrimarySeq = seq;
            currentPrimary = nextName;
        }
        if (seq !== primarySeq) {
            if (acknowledged && !hasNewerPendingPrimary(seq)) {
                syncAll();
            }
            return;
        }
        if (saved === false || caughtError) {
            syncAcknowledgedPrimary();
            syncAll();
            reportPrimaryFailure(caughtError);
            return;
        }
        syncAll();
    }

    async function handleAddExtra(name) {
        if (!name) return;
        if (!isExistingWorld(name) || name === currentPrimary || currentExtras.includes(name)) {
            syncAddControl();
            return;
        }
        const nextExtras = dedupeNames([...currentExtras, name]);
        try {
            await onUpdateExtras(nextExtras);
        } catch (err) {
            console.error('Failed to add additional lorebook binding', err);
            reportExtrasFailure(err);
            syncAddControl();
            return;
        }
        if (destroyed) return;
        currentExtras = nextExtras;
        syncAll();
    }

    async function handleRemoveExtra(name) {
        const nextExtras = currentExtras.filter((item) => item !== name);
        try {
            await onUpdateExtras(nextExtras);
        } catch (err) {
            console.error('Failed to remove additional lorebook binding', err);
            reportExtrasFailure(err);
            return;
        }
        if (destroyed) return;
        currentExtras = nextExtras;
        syncAll();
    }

    async function handlePromoteExtra(targetName) {
        if (!isExistingWorld(targetName)) return;
        const seq = ++primarySeq;
        pendingPrimarySeqs.add(seq);

        let primarySaved = false;
        let primaryError = null;
        try {
            primarySaved = await onUpdatePrimary(targetName);
        } catch (err) {
            primaryError = err;
            console.error('Failed to promote additional lorebook to primary', err);
        } finally {
            pendingPrimarySeqs.delete(seq);
        }
        if (destroyed) return;
        const prevPrimary = currentPrimary;
        const acknowledged = primarySaved !== false && !primaryError && seq > lastAckPrimarySeq;
        if (acknowledged) {
            lastAckPrimarySeq = seq;
            currentPrimary = targetName;
        }
        if (seq !== primarySeq) {
            if (acknowledged && !hasNewerPendingPrimary(seq)) {
                syncAll();
            }
            return;
        }
        if (primarySaved === false || primaryError) {
            syncAcknowledgedPrimary();
            syncAll();
            reportPrimaryFailure(primaryError);
            return;
        }

        const { nextPrimary, nextExtras } = computePrimarySwap(prevPrimary, targetName, currentExtras);
        currentPrimary = nextPrimary;
        try {
            await onUpdateExtras(nextExtras);
        } catch (err) {
            console.error('Failed to update additional lorebooks after promoting primary', err);
            if (destroyed) return;
            reportExtrasFailure(err);
            if (!hasNewerPendingPrimary(seq)) {
                syncAll();
            }
            return;
        }
        if (destroyed) return;
        currentExtras = nextExtras;
        if (!hasNewerPendingPrimary(seq)) {
            syncAll();
        }
        toastr?.success?.(formatMessage(tr('Primary lorebook set to \'${0}\'.'), nextPrimary));
    }

    async function handleCreatePrimary() {
        if (creatingWorld) return;
        const trimmedName = String(newInput.value ?? '').trim();
        if (!trimmedName) {
            showNewError(tr('Lorebook name cannot be empty.'));
            newInput.focus();
            return;
        }
        const lowerTarget = trimmedName.toLowerCase();
        if (currentWorldNames.some((existing) => existing.toLowerCase() === lowerTarget)) {
            showNewError(formatMessage(tr('A lorebook named \'${0}\' already exists.'), trimmedName));
            newInput.focus();
            return;
        }
        if (typeof onCreateWorld !== 'function') {
            throw new Error('openCharacterLorebookDialog: onCreateWorld callback is required');
        }

        creatingWorld = true;
        newConfirmBtn.disabled = true;
        newInput.disabled = true;
        let created = false;
        let createError = null;
        try {
            created = await onCreateWorld(trimmedName);
        } catch (err) {
            createError = err;
            console.error('Failed to create lorebook', err);
        } finally {
            creatingWorld = false;
            newConfirmBtn.disabled = false;
            newInput.disabled = false;
        }
        if (destroyed) return;

        if (created === false || createError) {
            const detail = createError ? buildErrorDetail(createError) : '';
            const msg = detail
                ? formatMessage(tr('Failed to create lorebook \'${0}\': ${1}'), trimmedName, detail)
                : formatMessage(tr('Failed to create lorebook \'${0}\'.'), trimmedName);
            showNewError(msg);
            toastr?.error?.(msg);
            return;
        }

        if (typeof onRefreshWorldNames === 'function') {
            try {
                const refreshed = await onRefreshWorldNames();
                if (destroyed) return;
                if (Array.isArray(refreshed)) {
                    currentWorldNames = dedupeNames(refreshed);
                }
            } catch (err) {
                console.error('Failed to refresh lorebook list after creation', err);
                const detail = buildErrorDetail(err);
                toastr?.error?.(formatMessage(tr('Failed to refresh lorebooks after creating \'${0}\': ${1}'), trimmedName, detail));
                if (destroyed) return;
                if (!currentWorldNames.includes(trimmedName)) {
                    currentWorldNames = [...currentWorldNames, trimmedName];
                }
            }
        } else if (!currentWorldNames.includes(trimmedName)) {
            currentWorldNames = [...currentWorldNames, trimmedName];
        }

        closeNewPrimaryRow();

        const seq = ++primarySeq;
        pendingPrimarySeqs.add(seq);
        let bound = false;
        let bindError = null;
        try {
            bound = await onUpdatePrimary(trimmedName);
        } catch (err) {
            bindError = err;
            console.error('Failed to bind newly created lorebook as primary', err);
        } finally {
            pendingPrimarySeqs.delete(seq);
        }
        if (destroyed) return;
        const acknowledged = bound !== false && !bindError && seq > lastAckPrimarySeq;
        if (acknowledged) {
            lastAckPrimarySeq = seq;
            currentPrimary = trimmedName;
        }
        if (seq !== primarySeq) {
            if (acknowledged && !hasNewerPendingPrimary(seq)) {
                syncAll();
            }
            return;
        }

        if (bound === false || bindError) {
            syncAcknowledgedPrimary();
            syncAll();
            reportPrimaryFailure(bindError);
            return;
        }

        syncAll();
        toastr?.success?.(formatMessage(tr('Created and bound lorebook \'${0}\'.'), trimmedName));
    }

    const cleanup = () => {
        if (destroyed) return;
        destroyed = true;
        destroyLukerSelectsIn(root);
    };

    const popup = new Popup(root, POPUP_TYPE.DISPLAY, '', {
        wide: true,
        allowVerticalScrolling: true,
        onClose: cleanup,
    });

    async function requestOpenEditor(name) {
        if (!isExistingWorld(name)) return;
        pendingEditorWorld = name;
        await popup.completeCancelled();
    }

    syncAll();

    try {
        await popup.show();
    } finally {
        cleanup();
    }

    if (pendingEditorWorld && typeof onOpenEditor === 'function') {
        await onOpenEditor(pendingEditorWorld);
    }
}

/**
 * Open the chat lorebook binding dialog.
 *
 * Uses a searchable single `luker-select` add picker that excludes currently
 * bound books, paired with a bound list supporting missing badges, editor
 * navigation, and immediate removal on both desktop and mobile viewports.
 *
 * @param {{
 *   chatId?: string,
 *   selectedNames?: string[],
 *   worldNames?: string[],
 *   onChangeSelection: (nextList: string[]) => Promise<string[] | void> | string[] | void,
 *   onOpenEditor?: (name: string) => Promise<void> | void,
 *   translate?: (key: string) => string,
 *   Popup: Function,
 *   POPUP_TYPE: Record<string, number>,
 *   toastr: { error: Function, success?: Function, info?: Function, warning?: Function },
 * }} options
 * @returns {Promise<void>}
 */
export async function openChatLorebookDialog({
    chatId = '',
    selectedNames = [],
    worldNames = [],
    onChangeSelection,
    onOpenEditor,
    translate,
    Popup,
    POPUP_TYPE,
    toastr,
}) {
    const tr = typeof translate === 'function' ? (key) => String(translate(key) ?? key) : (key) => String(key ?? '');
    const displayChatId = String(chatId || '').trim() || tr('Current chat');

    const currentWorldNames = dedupeNames(worldNames);
    const knownWorldNames = new Set(currentWorldNames);
    const isExistingWorld = (name) => Boolean(name) && knownWorldNames.has(name);

    let currentSelected = dedupeNames(selectedNames);
    let mutationQueue = Promise.resolve();
    let pendingEditorWorld = '';
    let destroyed = false;

    const reportFailure = (err) => {
        toastr?.error?.(formatMessage(tr('Failed to update chat lorebooks: ${0}'), buildErrorDetail(err)));
    };

    const root = h('div', { id: CHAT_DIALOG_ID, class: 'luker-lorebook-dialog luker-chat-lorebook-dialog' });

    const heading = h('h3', {
        class: 'luker-lorebook-heading',
        text: formatMessage(tr('Chat lorebooks for ${0}'), displayChatId),
    });

    const addControl = createLukerSelect({
        resolveModel: () => buildExcludedWorldModel(
            currentWorldNames,
            new Set(currentSelected),
            tr('Search and add a lorebook…'),
        ),
        syncBackingOptions: true,
        value: '',
        searchable: true,
        allowClear: false,
        placeholder: tr('Search and add a lorebook…'),
        searchPlaceholder: tr('Search lorebooks…'),
        emptyText: tr('No matching lorebooks.'),
        ariaLabel: tr('Add chat lorebook'),
        selectClassName: 'chat_world_info_selector',
        className: 'luker-lorebook-add-select luker-chat-lorebook-add-select',
        translate: tr,
        renderSelection: (item) => h('span', {
            class: 'luker-lorebook-option is-empty',
            text: String(item?.label || tr('Search and add a lorebook…')),
        }),
        onChange: (nextVal) => {
            void handleAdd(String(nextVal ?? ''));
        },
    });

    const listEl = h('div', { class: 'luker-lorebook-rows', role: 'list' });

    const section = h('section', { class: 'luker-lorebook-section' },
        h('div', { class: 'luker-lorebook-section__header' },
            h('p', {
                class: 'luker-lorebook-section__desc',
                text: tr('Selected lorebooks are bound to this chat and combined with global and character lorebooks. Alt+click opens the first bound lorebook.'),
            }),
        ),
        h('div', { class: 'luker-lorebook-add-row' }, addControl),
        listEl,
    );

    root.appendChild(heading);
    root.appendChild(section);

    function renderList() {
        clear(listEl);
        if (currentSelected.length === 0) {
            listEl.appendChild(h('div', {
                class: 'luker-lorebook-empty',
                text: tr('No chat lorebooks bound.'),
            }));
            return;
        }

        for (const name of currentSelected) {
            const missing = !knownWorldNames.has(name);
            const row = h('div', {
                class: missing ? 'luker-lorebook-row luker-chat-lorebook-row is-missing' : 'luker-lorebook-row luker-chat-lorebook-row',
                role: 'listitem',
                dataset: { worldName: name },
            },
            h('div', { class: 'luker-lorebook-row__info' },
                h('span', { class: 'luker-lorebook-row__name', text: name, title: name }),
                missing
                    ? h('span', {
                        class: 'luker-lorebook-badge is-missing',
                        title: tr('Lorebook file is missing on disk.'),
                        text: tr('Missing'),
                    })
                    : null,
            ),
            h('div', { class: 'luker-lorebook-row__actions' },
                h('button', {
                    type: 'button',
                    class: 'menu_button luker-lorebook-btn',
                    dataset: { action: 'open-chat-editor' },
                    disabled: missing,
                    title: tr('Open editor'),
                    onClick: () => {
                        void requestOpenEditor(name);
                    },
                },
                sharedIcon('externalLink', { size: 13 }),
                h('span', { text: tr('Open editor') })),
                h('button', {
                    type: 'button',
                    class: 'menu_button luker-lorebook-btn luker-lorebook-btn--danger',
                    dataset: { action: 'remove-chat-lorebook' },
                    title: tr('Remove'),
                    onClick: () => {
                        void handleRemove(name);
                    },
                },
                sharedIcon('trash', { size: 13 }),
                h('span', { text: tr('Remove') })),
            ));
            listEl.appendChild(row);
        }
    }

    function syncAll() {
        if (destroyed) return;
        renderList();
        addControl.sync('');
    }

    function enqueueMutation(computeNext, logLabel) {
        const task = mutationQueue.then(async () => {
            if (destroyed) return;
            const nextList = computeNext(currentSelected);
            if (nextList === null) {
                addControl.sync('');
                return;
            }
            let result;
            try {
                result = await onChangeSelection(nextList);
            } catch (err) {
                console.error(logLabel, err);
                if (destroyed) return;
                reportFailure(err);
                syncAll();
                return;
            }
            if (destroyed) return;
            currentSelected = Array.isArray(result) ? dedupeNames(result) : nextList;
            syncAll();
        });
        mutationQueue = task.catch(() => {});
        return task;
    }

    async function handleAdd(name) {
        if (!name) return;
        addControl.sync('');
        await enqueueMutation((latest) => {
            if (!isExistingWorld(name) || latest.includes(name)) {
                return null;
            }
            return dedupeNames([...latest, name]);
        }, 'Failed to add chat lorebook binding');
    }

    async function handleRemove(name) {
        await enqueueMutation(
            (latest) => latest.filter((item) => item !== name),
            'Failed to remove chat lorebook binding',
        );
    }

    const cleanup = () => {
        if (destroyed) return;
        destroyed = true;
        destroyLukerSelectsIn(root);
    };

    const popup = new Popup(root, POPUP_TYPE.DISPLAY, '', {
        wide: true,
        allowVerticalScrolling: true,
        onClose: cleanup,
    });

    async function requestOpenEditor(name) {
        if (!isExistingWorld(name)) return;
        pendingEditorWorld = name;
        await popup.completeCancelled();
    }

    syncAll();

    try {
        await popup.show();
    } finally {
        cleanup();
    }

    if (pendingEditorWorld && typeof onOpenEditor === 'function') {
        await onOpenEditor(pendingEditorWorld);
    }
}

/**
 * Open the persona lorebook binding dialog.
 *
 * Uses a searchable single `luker-select` with `allowClear`, missing-book
 * indicator, editor navigation, and an unbind button.
 *
 * @param {{
 *   personaName?: string,
 *   selectedName?: string,
 *   worldNames?: string[],
 *   onChangeSelection: (nextName: string) => Promise<void> | void,
 *   onOpenEditor?: (name: string) => Promise<void> | void,
 *   translate?: (key: string) => string,
 *   Popup: Function,
 *   POPUP_TYPE: Record<string, number>,
 *   toastr: { error: Function, success?: Function, info?: Function, warning?: Function },
 * }} options
 * @returns {Promise<void>}
 */
export async function openPersonaLorebookDialog({
    personaName = '',
    selectedName = '',
    worldNames = [],
    onChangeSelection,
    onOpenEditor,
    translate,
    Popup,
    POPUP_TYPE,
    toastr,
}) {
    const tr = typeof translate === 'function' ? (key) => String(translate(key) ?? key) : (key) => String(key ?? '');
    const displayPersonaName = String(personaName || '').trim();

    const currentWorldNames = dedupeNames(worldNames);
    const knownWorldNames = new Set(currentWorldNames);
    const isExistingWorld = (name) => Boolean(name) && knownWorldNames.has(name);

    let currentSelected = String(selectedName ?? '');
    let mutationQueue = Promise.resolve();
    let pendingEditorWorld = '';
    let destroyed = false;

    const reportFailure = (err) => {
        toastr?.error?.(formatMessage(tr('Failed to update persona lorebook: ${0}'), buildErrorDetail(err)));
    };

    const root = h('div', { id: PERSONA_DIALOG_ID, class: 'luker-lorebook-dialog luker-persona-lorebook-dialog' });

    const heading = h('h3', {
        class: 'luker-lorebook-heading',
        text: formatMessage(tr('Persona lorebook for ${0}'), displayPersonaName),
    });

    const selectControl = createLukerSelect({
        resolveModel: (val) => {
            const active = val !== undefined ? String(val ?? '') : currentSelected;
            return buildSingleWorldModel(currentWorldNames, knownWorldNames, active, tr);
        },
        syncBackingOptions: true,
        value: currentSelected,
        searchable: true,
        allowClear: true,
        placeholder: tr('None'),
        searchPlaceholder: tr('Search lorebooks…'),
        emptyText: tr('No matching lorebooks.'),
        ariaLabel: tr('Persona Lorebook'),
        selectClassName: 'persona_world_info_selector',
        className: 'luker-lorebook-primary-select luker-persona-lorebook-select',
        translate: tr,
        renderOption: (item) => {
            const val = String(item?.value ?? '');
            return renderLorebookOption(item, Boolean(val && !isExistingWorld(val)), tr, false);
        },
        renderSelection: (item) => {
            const val = String(item?.value ?? '');
            return renderLorebookOption(item, Boolean(val && !isExistingWorld(val)), tr, true);
        },
        onChange: (nextVal) => {
            void handleSelectionChange(String(nextVal ?? ''));
        },
    });

    const openEditorBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'open-persona-editor' },
        title: tr('Open editor'),
        onClick: () => {
            void requestOpenEditor(currentSelected);
        },
    },
    sharedIcon('externalLink', { size: 14 }),
    h('span', { text: tr('Open editor') }));

    const unbindBtn = h('button', {
        type: 'button',
        class: 'menu_button luker-lorebook-btn',
        dataset: { action: 'unbind-persona-lorebook' },
        title: tr('Unbind'),
        onClick: () => {
            if (!currentSelected) return;
            void handleSelectionChange('');
        },
    },
    sharedIcon('x', { size: 14 }),
    h('span', { text: tr('Unbind') }));

    const missingNote = h('div', {
        class: 'luker-lorebook-missing-note',
        hidden: true,
    },
    sharedIcon('alert', { size: 14 }),
    h('span', { text: tr('Persona lorebook is missing on disk.') }));

    const section = h('section', { class: 'luker-lorebook-section' },
        h('div', { class: 'luker-lorebook-section__header' },
            h('p', {
                class: 'luker-lorebook-section__desc',
                text: tr('A selected lorebook is bound to this persona and combined with global, character, and chat lorebooks.'),
            }),
        ),
        h('div', { class: 'luker-lorebook-primary-row' },
            selectControl,
            h('div', { class: 'luker-lorebook-primary-actions' },
                openEditorBtn,
                unbindBtn,
            ),
        ),
        missingNote,
    );

    root.appendChild(heading);
    root.appendChild(section);

    function syncControls() {
        if (destroyed) return;
        selectControl.sync(currentSelected);
        const hasSelection = Boolean(currentSelected);
        const exists = isExistingWorld(currentSelected);
        openEditorBtn.disabled = !exists;
        unbindBtn.disabled = !hasSelection;
        missingNote.hidden = !(hasSelection && !exists);
    }

    function enqueueSelection(nextName) {
        const task = mutationQueue.then(async () => {
            if (destroyed) return;
            try {
                await onChangeSelection(nextName);
            } catch (err) {
                console.error('Failed to update persona lorebook binding', err);
                if (destroyed) return;
                syncControls();
                reportFailure(err);
                return;
            }
            if (destroyed) return;
            currentSelected = nextName;
            syncControls();
        });
        mutationQueue = task.catch(() => {});
        return task;
    }

    async function handleSelectionChange(nextName) {
        await enqueueSelection(nextName);
    }

    const cleanup = () => {
        if (destroyed) return;
        destroyed = true;
        destroyLukerSelectsIn(root);
    };

    const popup = new Popup(root, POPUP_TYPE.DISPLAY, '', {
        wide: true,
        allowVerticalScrolling: true,
        onClose: cleanup,
    });

    async function requestOpenEditor(name) {
        if (!isExistingWorld(name)) return;
        pendingEditorWorld = name;
        await popup.completeCancelled();
    }

    syncControls();

    try {
        await popup.show();
    } finally {
        cleanup();
    }

    if (pendingEditorWorld && typeof onOpenEditor === 'function') {
        await onOpenEditor(pendingEditorWorld);
    }
}
