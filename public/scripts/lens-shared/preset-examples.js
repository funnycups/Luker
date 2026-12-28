// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared built-in plugin preset helpers and Workbench reference actions.
 */

import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    copyBuiltinPresetToLibrary as copyBuiltinPresetToLibraryCore,
} from '../lib/builtin-presets.js';
import { escapeHtml } from '../lib/html-escape.js';
import { getWorkbenchApi } from './workbench-api.js';
export { openBuiltinPresetViewer } from './builtin-preset-viewer.js';

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
const i18n = (text) => defaultContext()?.translate?.(text) ?? String(text ?? '');
const i18nFormat = (key, ...values) => i18n(key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));

export const PRESET_EXAMPLES = BUILTIN_PRESET_IDS;

/**
 * Resolve the built-in preset id matching an orchestration/plugin mode.
 * @param {string} [mode]
 * @returns {'agent-director' | 'plugin-only'}
 */
export function builtinIdForMode(mode = '') {
    return String(mode || '').trim() === 'director'
        ? BUILTIN_PRESET_IDS.agentDirector
        : BUILTIN_PRESET_IDS.pluginOnly;
}

/**
 * Resolve the built-in preset ref matching an orchestration/plugin mode.
 * @param {string} [mode]
 * @returns {'luker:builtin:agent-director' | 'luker:builtin:plugin-only'}
 */
export function builtinRefForMode(mode = '') {
    return String(mode || '').trim() === 'director'
        ? BUILTIN_PRESET_REFS.agentDirector
        : BUILTIN_PRESET_REFS.pluginOnly;
}

export async function confirmPresetOverwrite(name, context = defaultContext()) {
    const ctx = context ?? defaultContext();
    const body = `<b>${escapeHtml(i18n('Overwrite existing preset?'))}</b><p>${i18nFormat('A preset named "${0}" already exists. Overwriting it will replace its current settings.', escapeHtml(name))}</p>`;
    const Popup = ctx?.Popup;
    const POPUP_TYPE = ctx?.POPUP_TYPE;
    const POPUP_RESULT = ctx?.POPUP_RESULT;
    if (typeof Popup === 'function' && POPUP_TYPE && POPUP_RESULT) {
        const popup = new Popup(body, POPUP_TYPE.CONFIRM, '', {
            okButton: i18n('Overwrite'),
            cancelButton: i18n('Cancel'),
        });
        return (await popup.show()) === POPUP_RESULT.AFFIRMATIVE;
    }
    if (typeof ctx?.callGenericPopup === 'function') {
        const res = await ctx.callGenericPopup(body, POPUP_TYPE?.CONFIRM ?? 2, '', {
            okButton: i18n('Overwrite'),
            cancelButton: i18n('Cancel'),
        });
        return res === (POPUP_RESULT?.AFFIRMATIVE ?? 1) || res === true;
    }
    return Boolean(globalThis.confirm?.(`${i18n('Overwrite existing preset?')}\n\n${name}`));
}

/**
 * Copy a built-in preset into the user's OpenAI preset library without switching the active preset.
 * Prompts for overwrite confirmation via Popup when `targetName` already exists unless overridden.
 *
 * @param {string} refOrId
 * @param {string} targetName
 * @param {{ context?: object, fetchImpl?: Function, confirmOverwrite?: ((name: string) => Promise<boolean>) | null }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function copyBuiltinPresetToLibrary(refOrId, targetName, {
    context = defaultContext(),
    fetchImpl = globalThis.fetch,
    confirmOverwrite = (name) => confirmPresetOverwrite(name, context),
} = {}) {
    return copyBuiltinPresetToLibraryCore(refOrId, targetName, {
        context,
        fetchImpl,
        confirmOverwrite: typeof confirmOverwrite === 'function' ? confirmOverwrite : undefined,
    });
}

/**
 * Open Preset Workbench with the matching editing mode and optional reference preset preselected.
 * @param {string} mode
 * @param {{ referencePreset?: string, workbench?: object }} [opts]
 * @returns {Promise<object>}
 */
export async function openPresetDerivation(mode, {
    referencePreset = '',
    workbench = getWorkbenchApi(defaultContext()),
} = {}) {
    if (typeof workbench?.open !== 'function') throw new Error(i18n('Workbench is unavailable.'));
    const presetMode = String(mode || '').trim() || 'custom';
    const ref = String(referencePreset || '').trim();
    const draft = ref
        ? i18nFormat('Help me derive a new chat completion preset (mode: ${0}) based on "${1}".', presetMode, ref)
        : i18nFormat('Help me derive a new chat completion preset (mode: ${0}).', presetMode);
    const handle = await workbench.open({ page: 'ask', ws: 'preset', draft });
    if (!handle) throw new Error(i18n('The preset workbench is unavailable.'));
    return handle;
}
