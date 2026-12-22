// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// Zero-jQuery actionable extensions for `luker-select`: pure selection/escape
// helpers, inline delete buttons, bulk select/delete/export toolbar, and nested
// group management without fake `<option>` headers.
//
// Deliberately dependency-free at module load so pure helpers stay importable
// in Node/jsdom unit tests without pulling in app bootstrap modules.

const SVG_NS = 'http://www.w3.org/2000/svg';
const OVERLAY_DISMISS_SYMBOL = Symbol.for('luker.overlay.dismiss');

const ACTION_ICON_PATHS = {
    check: 'M5 12.5l4.5 4.5L19 7.5',
    x: 'M6 6l12 12M18 6L6 18',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    pencil: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
    folderPlus: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2ZM12 10v6M9 13h6',
    folderMinus: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2ZM9 13h6',
    folderTree: 'M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1ZM20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1ZM3 5v14a2 2 0 0 0 2 2h3M3 10h5',
};

function makeEl(doc, tag, props = null, ...children) {
    const el = doc.createElement(tag);
    if (props) {
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') el.className = value;
            else if (key === 'text') el.textContent = String(value);
            else if (key === 'dataset' && typeof value === 'object') {
                for (const [dk, dv] of Object.entries(value)) {
                    if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
                }
            } else if (key.startsWith('on') && typeof value === 'function') {
                el.addEventListener(key.slice(2).toLowerCase(), value);
            } else if (value === true) {
                el.setAttribute(key, '');
            } else {
                el.setAttribute(key, String(value));
            }
        }
    }
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        if (typeof child === 'string') el.appendChild(doc.createTextNode(child));
        else el.appendChild(child);
    }
    return el;
}

function actionIcon(doc, name, size = 13) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ACTION_ICON_PATHS[name] || ACTION_ICON_PATHS.trash);
    svg.appendChild(path);
    return svg;
}

/**
 * Escapes the five HTML-significant characters so a user-supplied name can be
 * interpolated into an HTML string without breaking out of it.
 * @param {unknown} value Value to escape
 * @returns {string} Escaped string, or an empty string for null/undefined
 */
export function escapeHtmlText(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Builds the confirm-dialog body that lists the names about to be deleted.
 * @param {string[]} names Names to list
 * @returns {string} HTML body with one escaped name per line
 */
export function buildBulkDeleteConfirmBody(names) {
    return (Array.isArray(names) ? names : [])
        .map((name) => `· ${escapeHtmlText(name)}`)
        .join('<br>');
}

/**
 * Creates the selection set backing a dropdown's batch mode. Values are
 * compared as strings so a numeric option value and its string form match.
 * @returns {{
 *   has: (value: unknown) => boolean,
 *   toggle: (value: unknown) => boolean,
 *   add: (values: Iterable<unknown>) => void,
 *   remove: (values: Iterable<unknown>) => void,
 *   clear: () => void,
 *   values: () => string[],
 *   size: () => number,
 * }}
 */
export function createSelectionState() {
    /** @type {Set<string>} */
    const selected = new Set();

    return {
        has: (value) => selected.has(String(value)),
        toggle: (value) => {
            const key = String(value);
            if (selected.has(key)) {
                selected.delete(key);
                return false;
            }
            selected.add(key);
            return true;
        },
        add: (values) => {
            for (const value of values) {
                selected.add(String(value));
            }
        },
        remove: (values) => {
            for (const value of values) {
                selected.delete(String(value));
            }
        },
        clear: () => {
            selected.clear();
        },
        values: () => [...selected],
        size: () => selected.size,
    };
}

function normalizeGroups(rawGroups) {
    if (!Array.isArray(rawGroups)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of rawGroups) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.id ?? '').trim();
        const name = String(raw.name ?? '').trim();
        if (!id || !name || seen.has(id)) continue;
        seen.add(id);
        out.push({
            id,
            name,
            parentId: typeof raw.parentId === 'string' && raw.parentId.trim() ? raw.parentId.trim() : null,
        });
    }
    return out;
}

function defaultIsGroupableItem(item) {
    if (!item) return false;
    if (item.value === '' || item.value === 'gui' || item.missing) return false;
    if (item.element?.getAttribute?.('data-luker-char-bound') === '1') return false;
    return true;
}

/**
 * Create zero-jQuery actionable extensions attached to a `luker-select` instance.
 * Handles inline delete, batch selection toolbar (select-all / export / delete),
 * and nested group creation / rename / delete / assignment via a viewport-clamped popover.
 *
 * @param {{
 *   selectEl: HTMLSelectElement,
 *   ownerKey: string,
 *   actions: object,
 *   translate: (key: string) => string,
 *   rerender: (opts?: object) => void,
 *   getRenderedSelectableValues: () => string[],
 *   getMountTarget: () => HTMLElement,
 *   onGroupDeleted?: (groupId: string) => void,
 *   onSelectionChange?: () => void,
 *   close?: () => void,
 * }} ctx
 */
export function createActionableExtensions(ctx) {
    const {
        selectEl,
        ownerKey,
        actions = {},
        translate,
        rerender,
        getRenderedSelectableValues,
        getMountTarget,
        onGroupDeleted = null,
        onSelectionChange = null,
        close = null,
    } = ctx;

    const doc = selectEl.ownerDocument || document;
    const win = doc.defaultView || globalThis.window;
    const i18n = typeof translate === 'function' ? translate : (key) => String(key ?? '');

    const canDelete = typeof actions.canDelete === 'function' ? actions.canDelete : () => false;
    const onDelete = typeof actions.onDelete === 'function' ? actions.onDelete : null;
    const onBulkDelete = typeof actions.onBulkDelete === 'function' ? actions.onBulkDelete : null;
    const onBulkExport = typeof actions.onBulkExport === 'function' ? actions.onBulkExport : null;
    const groupCallbacks = actions.presetGroupCallbacks || null;
    const isGroupableItem = typeof actions.isGroupableItem === 'function'
        ? actions.isGroupableItem
        : defaultIsGroupableItem;

    const bulkDeleteEnabled = Boolean(onBulkDelete);
    const bulkExportEnabled = Boolean(onBulkExport);
    const hasBulkActions = bulkDeleteEnabled || bulkExportEnabled;
    const hasInlineDelete = Boolean(onDelete);
    const hasGroups = Boolean(groupCallbacks);

    const selection = createSelectionState();

    let ctxMenuEl = null;
    let ctxMenuAbort = null;
    let ctxMenuNames = [];
    let ctxMenuPos = null;

    const buildItemData = (item) => ({
        ownerKey,
        value: String(item.value ?? ''),
        text: String(item.label ?? '').trim(),
        element: item.element instanceof HTMLOptionElement ? item.element : null,
        selectElement: selectEl,
    });

    const getSelectedItems = () => selection.values()
        .map((value) => {
            const optionEl = Array.from(selectEl.options).find((opt) => String(opt.value) === value) || null;
            if (!optionEl) return null;
            return {
                ownerKey,
                value,
                text: String(optionEl.textContent ?? '').trim(),
                element: optionEl,
                selectElement: selectEl,
            };
        })
        .filter((itemData) => itemData !== null && canDelete(itemData));

    const pruneSelection = () => {
        if (selection.size() === 0) return;
        const liveValues = new Set(Array.from(selectEl.options, (opt) => String(opt.value)));
        const staleValues = selection.values().filter((value) => !liveValues.has(value));
        if (staleValues.length > 0) {
            selection.remove(staleValues);
        }
    };

    const promptText = async (message, defaultValue = '') => {
        if (typeof actions.prompt === 'function') {
            return await actions.prompt(message, defaultValue);
        }
        return win?.prompt?.(message, defaultValue) ?? null;
    };

    const confirmAction = async (message) => {
        if (typeof actions.confirm === 'function') {
            return Boolean(await actions.confirm(message));
        }
        return Boolean(win?.confirm?.(message));
    };

    const syncGroupMenuSelectionState = (selectedNames = []) => {
        const activeSet = new Set(selectedNames);
        const buttons = doc.querySelectorAll('.luker-select-option__group');
        for (const btn of buttons) {
            if (!(btn instanceof HTMLElement) || btn.dataset.lukerActionOwner !== ownerKey) continue;
            const name = String(btn.dataset.optionText ?? '').trim();
            btn.classList.toggle('is-menu-selected', activeSet.has(name));
        }
    };

    const dismissContextMenu = () => {
        if (ctxMenuAbort) {
            ctxMenuAbort.abort();
            ctxMenuAbort = null;
        }
        if (ctxMenuEl) {
            if (typeof ctxMenuEl.hidePopover === 'function' && ctxMenuEl.hasAttribute('popover')) {
                try {
                    ctxMenuEl.hidePopover();
                } catch {
                    // Popover may already be closed when an ancestor dialog closed.
                }
            }
            ctxMenuEl.remove();
            ctxMenuEl = null;
        }
        ctxMenuNames = [];
        ctxMenuPos = null;
        syncGroupMenuSelectionState([]);
    };

    const dismissContextMenuIfOpen = () => {
        if (!ctxMenuEl) return false;
        dismissContextMenu();
        return true;
    };

    const isInsideContextMenu = (target) => (
        Boolean(ctxMenuEl && target instanceof Node && ctxMenuEl.contains(target))
    );

    const positionContextMenu = (menu, x, y) => {
        const margin = 8;
        const vv = win?.visualViewport;
        const vpLeft = vv?.offsetLeft ?? 0;
        const vpTop = vv?.offsetTop ?? 0;
        const vpWidth = vv?.width ?? win?.innerWidth ?? doc.documentElement?.clientWidth ?? 1024;
        const vpHeight = vv?.height ?? win?.innerHeight ?? doc.documentElement?.clientHeight ?? 768;
        const menuWidth = menu.offsetWidth || 200;
        const menuHeight = menu.offsetHeight || 160;
        const left = Math.min(Math.max(vpLeft + margin, x), Math.max(vpLeft + margin, vpLeft + vpWidth - menuWidth - margin));
        const top = Math.min(Math.max(vpTop + margin, y), Math.max(vpTop + margin, vpTop + vpHeight - menuHeight - margin));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
    };

    const afterGroupMutation = () => {
        if (typeof groupCallbacks?.rebuild === 'function') {
            groupCallbacks.rebuild();
        }
        rerender();
    };

    const showGroupContextMenu = (anchorBtn, itemName) => {
        if (!groupCallbacks) return;
        const keepPosition = Boolean(ctxMenuEl);
        let selectedNames = [itemName].filter(Boolean);
        if (keepPosition && selectedNames.length) {
            if (ctxMenuNames.includes(itemName)) {
                selectedNames = ctxMenuNames.length > 1
                    ? ctxMenuNames.filter((name) => name !== itemName)
                    : ctxMenuNames;
            } else {
                selectedNames = [...ctxMenuNames, itemName];
            }
        }
        selectedNames = Array.from(new Set(selectedNames));
        const prevPos = keepPosition ? ctxMenuPos : null;

        dismissContextMenu();

        const groups = normalizeGroups(groupCallbacks.getGroups?.());
        const selectedGroups = selectedNames.map((name) => groupCallbacks.getGroupForPreset?.(name) || null);
        const currentGroup = selectedNames.length === 1 ? selectedGroups[0] : null;
        const commonGroup = selectedGroups.length > 0
            && selectedGroups.every((group) => group?.id === selectedGroups[0]?.id)
            ? selectedGroups[0]
            : null;
        const hasGroupedItem = selectedGroups.some(Boolean);

        const menu = makeEl(doc, 'div', {
            class: 'luker-select-ctx-menu',
            role: 'menu',
            dataset: { lukerActionOwner: ownerKey },
            onPointerdown: (e) => e.stopPropagation(),
            onMousedown: (e) => e.stopPropagation(),
            onTouchstart: (e) => e.stopPropagation(),
            onClick: (e) => e.stopPropagation(),
        });

        const newGroupBtn = makeEl(doc, 'button', {
            type: 'button',
            class: 'luker-select-ctx-menu__item is-new',
            role: 'menuitem',
            dataset: { action: 'new' },
            onClick: async (event) => {
                event.preventDefault();
                event.stopPropagation();
                const namesToAssign = [...selectedNames];
                dismissContextMenu();
                const rawName = await promptText(i18n('Preset group name:'));
                const name = String(rawName ?? '').trim();
                if (!name) return;
                const groupId = await groupCallbacks.createGroup(name, commonGroup?.id || null);
                if (groupId) {
                    for (const selectedName of namesToAssign) {
                        await groupCallbacks.addToGroup(selectedName, groupId);
                    }
                }
                afterGroupMutation();
            },
        }, actionIcon(doc, 'folderPlus', 13), makeEl(doc, 'span', { text: i18n('New Preset Group...') }));
        menu.appendChild(newGroupBtn);

        if (groups.length > 0) {
            menu.appendChild(makeEl(doc, 'div', { class: 'luker-select-ctx-menu__divider', role: 'separator' }));

            const statusLabel = selectedNames.length > 1
                ? `${i18n('Selected presets')}: ${selectedNames.length}`
                : currentGroup
                    ? `${i18n('Current group')}: ${currentGroup.name}`
                    : i18n('Current group: Ungrouped');
            menu.appendChild(makeEl(doc, 'div', {
                class: 'luker-select-ctx-menu__item is-label',
                text: statusLabel,
            }));

            for (const group of groups) {
                const isActive = selectedNames.length > 0
                    && selectedGroups.every((g) => g?.id === group.id);
                const depth = typeof groupCallbacks.getGroupDepth === 'function'
                    ? Number(groupCallbacks.getGroupDepth(group.id) || 0)
                    : 0;
                const indent = '\u00A0'.repeat(Math.max(0, depth) * 2);
                const prefix = depth > 0 ? '└ ' : '';
                const labelText = isActive
                    ? `${indent}${prefix}${i18n('In group')}: ${group.name}`
                    : `${indent}${prefix}${i18n('Move to group')}: ${group.name}`;

                const itemBtn = makeEl(doc, 'button', {
                    type: 'button',
                    class: ['luker-select-ctx-menu__item', isActive ? 'is-active' : ''].filter(Boolean).join(' '),
                    role: 'menuitem',
                    dataset: { action: 'move', groupId: group.id },
                    onClick: async (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const namesToMove = [...selectedNames];
                        dismissContextMenu();
                        if (isActive) return;
                        for (const selectedName of namesToMove) {
                            await groupCallbacks.addToGroup(selectedName, group.id);
                        }
                        afterGroupMutation();
                    },
                },
                isActive ? actionIcon(doc, 'check', 12) : null,
                makeEl(doc, 'span', { text: labelText }),
                );
                menu.appendChild(itemBtn);
            }
        }

        if (hasGroupedItem) {
            menu.appendChild(makeEl(doc, 'div', { class: 'luker-select-ctx-menu__divider', role: 'separator' }));
            menu.appendChild(makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-ctx-menu__item is-remove',
                role: 'menuitem',
                dataset: { action: 'remove' },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const namesToRemove = [...selectedNames];
                    dismissContextMenu();
                    for (const selectedName of namesToRemove) {
                        await groupCallbacks.removeFromGroup(selectedName);
                    }
                    afterGroupMutation();
                },
            }, actionIcon(doc, 'folderMinus', 13), makeEl(doc, 'span', { text: i18n('Remove from preset group') })));
        } else if (groups.length === 0) {
            menu.appendChild(makeEl(doc, 'div', { class: 'luker-select-ctx-menu__divider', role: 'separator' }));
            menu.appendChild(makeEl(doc, 'div', {
                class: 'luker-select-ctx-menu__item is-label',
                text: i18n('No preset groups yet'),
            }));
        }

        const rect = anchorBtn.getBoundingClientRect();
        const x = prevPos ? prevPos.x : rect.right + 6;
        const y = prevPos ? prevPos.y : rect.top + rect.height / 2;

        menu.style.position = 'fixed';
        menu.style.left = `${Math.round(x)}px`;
        menu.style.top = `${Math.round(y)}px`;

        const mount = getMountTarget?.() || doc.body;
        menu[OVERLAY_DISMISS_SYMBOL] = dismissContextMenu;
        mount.appendChild(menu);
        if (typeof menu.showPopover === 'function') {
            menu.setAttribute('popover', 'manual');
            try {
                menu.showPopover();
            } catch {
                menu.removeAttribute('popover');
            }
        }
        positionContextMenu(menu, x, y);

        ctxMenuEl = menu;
        ctxMenuNames = selectedNames;
        ctxMenuPos = { x: parseFloat(menu.style.left) || x, y: parseFloat(menu.style.top) || y };
        syncGroupMenuSelectionState(selectedNames);

        ctxMenuAbort = new AbortController();
        doc.addEventListener('pointerdown', (event) => {
            const target = event.target;
            if (!(target instanceof Element)) {
                dismissContextMenu();
                return;
            }
            if (menu.contains(target)) return;
            const groupBtn = target.closest('.luker-select-option__group');
            if (groupBtn instanceof HTMLElement && groupBtn.dataset.lukerActionOwner === ownerKey) return;
            dismissContextMenu();
        }, { capture: true, signal: ctxMenuAbort.signal });

        doc.addEventListener('keydown', (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                dismissContextMenu();
            }
        }, { capture: true, signal: ctxMenuAbort.signal });
    };

    /**
     * Build a nested group tree from real `<option>` items and `presetGroupCallbacks.getGroups()`.
     * Preserves empty groups so newly created groups remain visible for management.
     */
    const buildGroupTreeModel = (items) => {
        const normalizedGroups = normalizeGroups(groupCallbacks?.getGroups?.());
        const groupById = new Map(normalizedGroups.map((g) => [g.id, g]));
        const itemsByGroupId = new Map();
        const pinned = [];
        const ungrouped = [];

        for (const item of items) {
            if (!isGroupableItem(item)) {
                if (item.value === '' || item.value === 'gui' || item.element?.getAttribute?.('data-luker-char-bound') === '1') {
                    pinned.push(item);
                } else {
                    ungrouped.push(item);
                }
                continue;
            }
            const name = String(item.label ?? '').trim();
            const group = groupCallbacks?.getGroupForPreset?.(name) || null;
            if (group?.id && groupById.has(group.id)) {
                if (!itemsByGroupId.has(group.id)) {
                    itemsByGroupId.set(group.id, []);
                }
                itemsByGroupId.get(group.id).push(item);
            } else {
                ungrouped.push(item);
            }
        }

        const childrenByParent = new Map();
        const roots = [];
        for (const group of normalizedGroups) {
            const hasValidParent = Boolean(group.parentId) && group.parentId !== group.id && groupById.has(group.parentId);
            if (hasValidParent) {
                if (!childrenByParent.has(group.parentId)) {
                    childrenByParent.set(group.parentId, []);
                }
                childrenByParent.get(group.parentId).push(group);
            } else {
                roots.push(group);
            }
        }

        const visited = new Set();
        const ancestorGroupIdsByValue = new Map();

        const buildNode = (group, depth, ancestors) => {
            if (visited.has(group.id)) return null;
            visited.add(group.id);
            const nextAncestors = [...ancestors, group.id];
            const ownItems = itemsByGroupId.get(group.id) || [];
            for (const item of ownItems) {
                if (!ancestorGroupIdsByValue.has(item.value)) {
                    ancestorGroupIdsByValue.set(item.value, nextAncestors);
                }
            }
            const childNodes = [];
            let descendantCount = 0;
            for (const child of childrenByParent.get(group.id) || []) {
                const childNode = buildNode(child, depth + 1, nextAncestors);
                if (childNode) {
                    childNodes.push(childNode);
                    descendantCount += childNode.totalCount;
                }
            }
            return {
                id: group.id,
                name: group.name,
                depth,
                totalCount: ownItems.length + descendantCount,
                items: ownItems,
                children: childNodes,
            };
        };

        const builtGroups = [];
        for (const root of roots) {
            const node = buildNode(root, 0, []);
            if (node) builtGroups.push(node);
        }
        // Rescue detached cycles so no group or option disappears.
        for (const group of normalizedGroups) {
            if (!visited.has(group.id)) {
                const node = buildNode(group, 0, []);
                if (node) builtGroups.push(node);
            }
        }

        return {
            pinned,
            ungrouped,
            groups: builtGroups,
            flatOptions: items,
            ancestorGroupIdsByValue,
        };
    };

    const canSelectItemForBulk = (item) => {
        if (!hasBulkActions) return false;
        return Boolean(canDelete(buildItemData(item)));
    };

    const renderRowCheckbox = (item) => {
        if (!canSelectItemForBulk(item)) return null;
        const val = String(item.value ?? '');
        const checkbox = makeEl(doc, 'input', {
            type: 'checkbox',
            class: 'luker-select-option__checkbox',
            tabindex: '-1',
            title: String(item.label ?? ''),
            dataset: {
                lukerActionOwner: ownerKey,
                optionValue: val,
            },
            onClick: (event) => {
                event.stopPropagation();
                if (checkbox.checked) {
                    selection.add([val]);
                } else {
                    selection.remove([val]);
                }
                onSelectionChange?.();
            },
        });
        checkbox.checked = selection.has(val);
        return checkbox;
    };

    const renderRowActions = (item) => {
        const itemData = buildItemData(item);
        const showGroupBtn = hasGroups && isGroupableItem(item);
        const showDeleteBtn = hasInlineDelete && Boolean(canDelete(itemData));
        if (!showGroupBtn && !showDeleteBtn) return null;

        const wrap = makeEl(doc, 'span', { class: 'luker-select-option__actions' });

        if (showGroupBtn) {
            const title = i18n('Manage preset group');
            const groupBtn = makeEl(doc, 'button', {
                type: 'button',
                class: [
                    'luker-select-option__group',
                    ctxMenuNames.includes(itemData.text) ? 'is-menu-selected' : '',
                ].filter(Boolean).join(' '),
                tabindex: '-1',
                title,
                'aria-label': title,
                dataset: {
                    lukerActionOwner: ownerKey,
                    optionValue: itemData.value,
                    optionText: itemData.text,
                },
                onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!itemData.text) return;
                    showGroupContextMenu(groupBtn, itemData.text);
                },
            }, actionIcon(doc, 'folderTree', 13));
            wrap.appendChild(groupBtn);
        }

        if (showDeleteBtn) {
            const title = String(actions.deleteButtonTitle || i18n('Delete'));
            const deleteBtn = makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-option__delete',
                tabindex: '-1',
                title,
                'aria-label': title,
                dataset: {
                    lukerActionOwner: ownerKey,
                    optionValue: itemData.value,
                    optionText: itemData.text,
                },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!canDelete(itemData)) return;
                    close?.();
                    await onDelete(itemData);
                },
            }, actionIcon(doc, 'trash', 13));
            wrap.appendChild(deleteBtn);
        }

        return wrap;
    };

    const renderGroupHeaderActions = (groupNode) => {
        if (!hasGroups) return null;
        const subgroupTitle = i18n('New sub-group');
        const renameTitle = i18n('Rename preset group');
        const deleteTitle = i18n('Delete preset group');

        return makeEl(doc, 'span', { class: 'luker-select-group__actions' },
            makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-group__action',
                tabindex: '-1',
                title: subgroupTitle,
                'aria-label': subgroupTitle,
                dataset: { action: 'subgroup', groupId: groupNode.id, lukerActionOwner: ownerKey },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const rawName = await promptText(i18n('Sub-group name:'));
                    const name = String(rawName ?? '').trim();
                    if (!name) return;
                    await groupCallbacks.createGroup(name, groupNode.id);
                    afterGroupMutation();
                },
            }, actionIcon(doc, 'folderPlus', 12)),
            makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-group__action',
                tabindex: '-1',
                title: renameTitle,
                'aria-label': renameTitle,
                dataset: { action: 'rename', groupId: groupNode.id, lukerActionOwner: ownerKey },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const groups = normalizeGroups(groupCallbacks.getGroups?.());
                    const group = groups.find((g) => g.id === groupNode.id);
                    if (!group) return;
                    const rawName = await promptText(i18n('Rename preset group:'), group.name);
                    const nextName = String(rawName ?? '').trim();
                    if (!nextName || nextName === group.name) return;
                    await groupCallbacks.renameGroup(groupNode.id, nextName);
                    afterGroupMutation();
                },
            }, actionIcon(doc, 'pencil', 12)),
            makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-group__action is-danger',
                tabindex: '-1',
                title: deleteTitle,
                'aria-label': deleteTitle,
                dataset: { action: 'delete', groupId: groupNode.id, lukerActionOwner: ownerKey },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!await confirmAction(i18n('Delete this preset group? Presets will become ungrouped.'))) return;
                    onGroupDeleted?.(groupNode.id);
                    await groupCallbacks.deleteGroup(groupNode.id);
                    afterGroupMutation();
                },
            }, actionIcon(doc, 'trash', 12)),
        );
    };

    const renderGroupToolbar = () => {
        if (!hasGroups) return null;
        return makeEl(doc, 'div', { class: 'luker-select-group-toolbar' },
            makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-group-toolbar__new',
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const rawName = await promptText(i18n('Preset group name:'));
                    const name = String(rawName ?? '').trim();
                    if (!name) return;
                    await groupCallbacks.createGroup(name, null);
                    afterGroupMutation();
                },
            }, actionIcon(doc, 'folderPlus', 13), makeEl(doc, 'span', { text: i18n('New Preset Group...') })),
        );
    };

    const renderBulkToolbar = () => {
        if (!hasBulkActions || selection.size() === 0) return null;
        const renderedValues = getRenderedSelectableValues();
        const allRenderedSelected = renderedValues.length > 0 && renderedValues.every((v) => selection.has(v));
        const selectAllTitle = String(actions.selectAllTitle || i18n('Select all'));
        const selectedLabel = String(actions.selectedLabel || i18n('Selected'));
        const bulkDeleteTitle = String(actions.bulkDeleteButtonTitle || i18n('Delete'));
        const bulkExportTitle = String(actions.bulkExportButtonTitle || i18n('Export'));
        const clearLabel = String(actions.clearSelectionLabel || i18n('Clear selection'));

        const selectAllCheckbox = makeEl(doc, 'input', {
            type: 'checkbox',
            class: 'luker-select-bulk-toolbar__select-all',
            title: selectAllTitle,
            'aria-label': selectAllTitle,
            dataset: { lukerActionOwner: ownerKey },
            onClick: (event) => {
                event.stopPropagation();
                const values = getRenderedSelectableValues();
                if (!values.length) return;
                if (values.every((v) => selection.has(v))) {
                    selection.remove(values);
                } else {
                    selection.add(values);
                }
                onSelectionChange?.();
            },
        });
        selectAllCheckbox.checked = allRenderedSelected;

        const toolbar = makeEl(doc, 'div', {
            class: 'luker-select-bulk-toolbar',
            dataset: { lukerActionOwner: ownerKey },
        },
        selectAllCheckbox,
        makeEl(doc, 'span', {
            class: 'luker-select-bulk-toolbar__count',
            text: `${selectedLabel}: ${selection.size()}`,
        }),
        bulkExportEnabled
            ? makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-bulk-toolbar__export',
                title: bulkExportTitle,
                'aria-label': bulkExportTitle,
                dataset: { lukerActionOwner: ownerKey },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const items = getSelectedItems();
                    if (!items.length) return;
                    close?.();
                    await onBulkExport(items);
                },
            }, makeEl(doc, 'span', { text: bulkExportTitle }))
            : null,
        bulkDeleteEnabled
            ? makeEl(doc, 'button', {
                type: 'button',
                class: 'luker-select-bulk-toolbar__delete',
                title: bulkDeleteTitle,
                'aria-label': bulkDeleteTitle,
                dataset: { lukerActionOwner: ownerKey },
                onClick: async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const items = getSelectedItems();
                    if (!items.length) return;
                    close?.();
                    await onBulkDelete(items);
                },
            }, makeEl(doc, 'span', { text: bulkDeleteTitle }))
            : null,
        makeEl(doc, 'button', {
            type: 'button',
            class: 'luker-select-bulk-toolbar__clear',
            title: clearLabel,
            'aria-label': clearLabel,
            dataset: { lukerActionOwner: ownerKey },
            onClick: (event) => {
                event.preventDefault();
                event.stopPropagation();
                selection.clear();
                onSelectionChange?.();
            },
        }, actionIcon(doc, 'x', 12)),
        );

        return toolbar;
    };

    const toggleRowSelection = (item) => {
        if (!canSelectItemForBulk(item)) return false;
        selection.toggle(item.value);
        onSelectionChange?.();
        return true;
    };

    const handleClose = () => {
        dismissContextMenu();
        selection.clear();
    };

    return {
        selection,
        hasBulkActions,
        hasInlineDelete,
        hasGroups,
        hasRowControls: hasBulkActions || hasInlineDelete || hasGroups,
        isBatchActive: () => selection.size() > 0,
        canSelectItemForBulk,
        buildGroupTreeModel,
        renderRowCheckbox,
        renderRowActions,
        renderGroupHeaderActions,
        renderGroupToolbar,
        renderBulkToolbar,
        toggleRowSelection,
        pruneSelection,
        isContextMenuOpen: () => Boolean(ctxMenuEl),
        isInsideContextMenu,
        dismissContextMenu,
        dismissContextMenuIfOpen,
        handleClose,
        destroy: handleClose,
    };
}
