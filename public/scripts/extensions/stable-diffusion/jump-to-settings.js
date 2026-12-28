// SPDX-License-Identifier: AGPL-3.0-or-later

import { createExternalFieldFocuser } from '../../lens-shared/behavior-summary.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';

const sharedFocuser = createExternalFieldFocuser();

/**
 * Collapse Workbench (when requested), open the Extensions drawer if closed,
 * expand the Image Generation inline-drawer if collapsed, and focus/highlight
 * the target element inside the Image Generation settings panel.
 *
 * @param {object} [options]
 * @param {object|null} [options.context]
 * @param {string} [options.targetId]
 * @param {string|null} [options.highlightSelector]
 * @param {{ focus: Function }|null} [options.focuser]
 * @param {boolean} [options.collapseWorkbench]
 * @param {Document|null} [options.doc]
 * @returns {boolean}
 */
export function openSdExtensionSettings({
    context = null,
    targetId = 'sd_sizing_section',
    highlightSelector = null,
    focuser = null,
    collapseWorkbench = true,
    doc = globalThis.document,
} = {}) {
    if (!doc) return false;

    if (collapseWorkbench) {
        const ctx = context || globalThis.Luker?.getContext?.() || null;
        getWorkbenchApi(ctx)?.collapse?.();
        const extDrawer = doc.getElementById('rm_extensions_block');
        if (extDrawer && extDrawer.classList.contains('closedDrawer')) {
            const extToggle = doc.querySelector('#extensions-settings-button > .drawer-toggle > .drawer-icon')
                || doc.querySelector('#extensions-settings-button .drawer-toggle')
                || doc.getElementById('extensions-settings-button');
            extToggle?.click?.();
        }
    }

    const focusTarget = () => {
        const target = doc.getElementById(targetId);
        if (!(target instanceof Element)) return false;

        const highlightEl = highlightSelector
            ? (target.closest?.(highlightSelector) || target)
            : target;
        const activeFocuser = focuser || sharedFocuser;
        return Boolean(activeFocuser.focus(target, { highlightEl }));
    };

    if (focusTarget()) {
        return true;
    }

    const ctx = context || globalThis.Luker?.getContext?.() || null;
    const sdApi = ctx?.getExtensionApi?.('sd');
    if (typeof sdApi?.ensureSettingsMounted === 'function') {
        void sdApi.ensureSettingsMounted().then(() => {
            focusTarget();
        });
        return true;
    }

    return false;
}
