// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CodeMirror modal popup for creating or editing one entry of
 * `extension_settings.workbench.customTools[]`.
 *
 * Validates before closing on Save:
 *   - name matches `/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/`
 *   - name is not already used by another custom tool
 *   - name does not shadow a built-in `wb_*` tool
 *   - parameters parses as a JSON Schema object
 *   - body compiles via `new AsyncFunction('args', 'ctx', body)`
 */

import { escapeHtml as esc } from '../../../lib/html-escape.js';
import { createCodeEditor } from '../../../lib/code-editor.js';
import {
    compileCustomToolBody,
    isBuiltinAgentToolName,
    isValidCustomToolName,
} from '../model/custom-tools.js';
import { i18n, i18nFormat } from '../i18n.js';

function buildPopupHtml(initial) {
    const v = initial && typeof initial === 'object' ? initial : {};
    const title = initial ? i18n('Edit custom tool') : i18n('Add custom tool');
    return `
<div class="wb-ct-editor">
    <h3 class="wb-ct-editor-title">${esc(title)}</h3>
    <div class="wb-ct-editor-warning">
        ${esc(i18n('Custom tool code runs with full access to your Luker session. Only paste code from trusted sources.'))}
    </div>

    <label class="wb-ct-editor-field">
        <div class="wb-ct-editor-label">${esc(i18n('Tool name (a-z, A-Z, 0-9, _, max 64)'))}</div>
        <input type="text" class="text_pole" data-wb-ct-name value="${esc(v.name || '')}">
    </label>

    <label class="wb-ct-editor-field">
        <div class="wb-ct-editor-label">${esc(i18n('Display name'))}</div>
        <input type="text" class="text_pole" data-wb-ct-displayname value="${esc(v.displayName || '')}">
    </label>

    <label class="wb-ct-editor-field">
        <div class="wb-ct-editor-label">${esc(i18n('Description'))}</div>
        <textarea class="text_pole" rows="2" data-wb-ct-description>${esc(v.description || '')}</textarea>
    </label>

    <div class="wb-ct-editor-field">
        <div class="wb-ct-editor-label">${esc(i18n('Parameters (OpenAI JSON Schema)'))}</div>
        <div class="wb-ct-editor-cm wb-ct-editor-cm-params" data-wb-ct-parameters></div>
    </div>

    <div class="wb-ct-editor-field">
        <div class="wb-ct-editor-label">${esc(i18n('Function body (async, args + ctx available)'))}</div>
        <div class="wb-ct-editor-cm wb-ct-editor-cm-body" data-wb-ct-body></div>
    </div>

    <div class="wb-ct-editor-validation" data-wb-ct-validation hidden></div>
</div>
    `;
}

function readFormState(dlg, editors) {
    return {
        name: String(dlg?.querySelector('[data-wb-ct-name]')?.value || '').trim(),
        displayName: String(dlg?.querySelector('[data-wb-ct-displayname]')?.value || ''),
        description: String(dlg?.querySelector('[data-wb-ct-description]')?.value || ''),
        parametersRaw: String(editors.parameters?.getValue() || ''),
        body: String(editors.body?.getValue() || ''),
    };
}

function showValidationError(dlg, message) {
    const msgEl = dlg?.querySelector('[data-wb-ct-validation]');
    if (!msgEl) return;
    msgEl.textContent = String(message || '');
    msgEl.hidden = false;
    msgEl.removeAttribute('hidden');
}

function clearValidationError(dlg) {
    const msgEl = dlg?.querySelector('[data-wb-ct-validation]');
    if (!msgEl) return;
    msgEl.textContent = '';
    msgEl.hidden = true;
}

/**
 * Validate raw custom tool form state before closing the editor modal.
 *
 * @param {{ name: string, displayName: string, description: string, parametersRaw: string, body: string }} raw
 * @param {{ nameInUse?: (name: string) => boolean, nameConflictsBuiltin?: (name: string) => boolean, initialEnabled?: boolean }} [opts]
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
export function validateCustomToolDraft(raw, {
    nameInUse = () => false,
    nameConflictsBuiltin = isBuiltinAgentToolName,
    initialEnabled = true,
} = {}) {
    const name = String(raw?.name || '').trim();
    if (!isValidCustomToolName(name)) {
        return {
            ok: false,
            error: i18n('Name must start with a letter and use only a-z, A-Z, 0-9, _ (max 64).'),
        };
    }
    if (nameInUse(name)) {
        return {
            ok: false,
            error: i18n('Name already used by another tool'),
        };
    }
    if (nameConflictsBuiltin(name)) {
        return {
            ok: false,
            error: i18n('Name conflicts with a built-in Workbench tool'),
        };
    }
    let parameters;
    try {
        const paramsRaw = String(raw?.parametersRaw || '').trim();
        parameters = paramsRaw ? JSON.parse(paramsRaw) : { type: 'object' };
        if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
            throw new Error(i18n('must be a JSON object'));
        }
    } catch (err) {
        return {
            ok: false,
            error: i18nFormat('Parameters must be valid JSON: ${0}', String(err?.message || err)),
        };
    }
    try {
        compileCustomToolBody(raw?.body || '');
    } catch (err) {
        return {
            ok: false,
            error: i18nFormat('Function body has syntax error: ${0}', String(err?.message || err)),
        };
    }
    return {
        ok: true,
        value: {
            name,
            displayName: String(raw?.displayName || ''),
            description: String(raw?.description || ''),
            enabled: Boolean(initialEnabled),
            parameters,
            body: String(raw?.body || ''),
        },
    };
}

/**
 * Opens the CodeMirror popup editor for creating or editing a Workbench custom tool.
 *
 * @param {{
 *   initial?: object | null,
 *   nameInUse?: (name: string) => boolean,
 *   nameConflictsBuiltin?: (name: string) => boolean,
 *   context?: object | null,
 * }} [opts]
 * @returns {Promise<object | null>}
 */
export async function openCustomToolEditor({
    initial = null,
    nameInUse = () => false,
    nameConflictsBuiltin = isBuiltinAgentToolName,
    context = null,
} = {}) {
    const ctx = context || globalThis.Luker?.getContext?.() || globalThis.lukerContext || null;
    const Popup = ctx?.Popup;
    const POPUP_TYPE = ctx?.POPUP_TYPE;
    const POPUP_RESULT = ctx?.POPUP_RESULT;
    if (typeof Popup !== 'function' || !POPUP_TYPE || !POPUP_RESULT) {
        throw new Error(i18n('Popup dialog API is unavailable.'));
    }

    const v = initial && typeof initial === 'object' ? initial : {};
    const initialEnabled = typeof v.enabled === 'boolean' ? v.enabled : true;
    const parametersRendered = typeof v.parameters === 'string'
        ? v.parameters
        : JSON.stringify(v.parameters || { type: 'object', properties: {} }, null, 2);
    const html = buildPopupHtml(initial);
    let validated = null;

    const mountController = new AbortController();
    const editors = { parameters: null, body: null };
    let mountError = null;
    let mountPromise = null;

    function destroyEditors() {
        mountController.abort();
        editors.parameters?.destroy();
        editors.body?.destroy();
        editors.parameters = null;
        editors.body = null;
    }

    function ensureEditorsMounting(dlg) {
        if (mountPromise || mountController.signal.aborted) {
            return mountPromise;
        }
        const paramsEl = dlg?.querySelector('[data-wb-ct-parameters]');
        const bodyEl = dlg?.querySelector('[data-wb-ct-body]');
        if (!paramsEl || !bodyEl) {
            return null;
        }
        mountError = null;
        mountPromise = Promise.all([
            createCodeEditor(paramsEl, {
                value: parametersRendered,
                language: 'json',
                tabSize: 2,
                ariaLabel: i18n('Parameters (OpenAI JSON Schema)'),
                signal: mountController.signal,
            }),
            createCodeEditor(bodyEl, {
                value: String(v.body || ''),
                language: 'javascript',
                tabSize: 2,
                ariaLabel: i18n('Function body (async, args + ctx available)'),
                signal: mountController.signal,
            }),
        ]).then(([paramsHandle, bodyHandle]) => {
            if (mountController.signal.aborted) {
                paramsHandle?.destroy();
                bodyHandle?.destroy();
                return;
            }
            editors.parameters = paramsHandle;
            editors.body = bodyHandle;
        }).catch((err) => {
            if (mountController.signal.aborted) return;
            mountError = err;
            mountPromise = null;
            console.error('[workbench/custom-tool-editor] Failed to mount CodeMirror:', err);
            showValidationError(dlg, String(err?.message || err));
        });
        return mountPromise;
    }

    const popup = new Popup(html, POPUP_TYPE.CONFIRM, '', {
        okButton: i18n('Save'),
        cancelButton: i18n('Cancel'),
        wide: true,
        large: true,
        allowVerticalScrolling: true,
        onOpen: (p) => {
            ensureEditorsMounting(p.dlg);
        },
        onClosing: async (p) => {
            if (p.result !== POPUP_RESULT.AFFIRMATIVE) {
                return true;
            }
            const pendingMount = ensureEditorsMounting(p.dlg);
            if (pendingMount) {
                await pendingMount;
            }
            if (mountError || !editors.parameters || !editors.body) {
                showValidationError(p.dlg, String(mountError?.message || i18n('Code editor failed to initialize')));
                return false;
            }
            clearValidationError(p.dlg);
            const raw = readFormState(p.dlg, editors);
            const verdict = validateCustomToolDraft(raw, {
                nameInUse,
                nameConflictsBuiltin,
                initialEnabled,
            });
            if (!verdict.ok) {
                showValidationError(p.dlg, verdict.error);
                return false;
            }
            validated = verdict.value;
            return true;
        },
        onClose: () => {
            destroyEditors();
        },
    });

    try {
        const showPromise = popup.show();
        ensureEditorsMounting(popup.dlg);
        const result = await showPromise;
        if (result !== POPUP_RESULT.AFFIRMATIVE || validated === null) {
            return null;
        }
        return validated;
    } finally {
        destroyEditors();
    }
}
