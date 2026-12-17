// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Section 3 of the Workbench API page: built-in virtual feature presets
// (plugin-only / agent-director), local JSON upload, and cancellable URL import.
// Always strips connection fields and saves strictly with `{ select: false }`.

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import { button, helpButton, pillTag } from '../ui/components.js';
import {
    BUILTIN_PRESET_REFS,
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
    listBuiltinPresetMetas,
} from '../../../lib/builtin-presets.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../../lib/openai-preset-fields.js';
import {
    confirmPresetOverwrite,
    copyBuiltinPresetToLibrary,
    openBuiltinPresetViewer,
    openPresetDerivation,
} from '../../../lens-shared/preset-examples.js';
import { suggestCopyName } from '../../../lens-shared/builtin-preset-viewer.js';

export const MAX_LOCAL_PRESET_BYTES = 2 * 1024 * 1024; // cap-ok: matches server MAX_PRESET_BYTES limit for OOM protection before JSON.parse
export const MAX_JSON_DEPTH = 32; // cap-ok: matches server MAX_JSON_DEPTH stack-overflow guard for recursive preset serializers

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const IMPORT_ERROR_KEYS = {
    missing_url: 'Please enter a preset JSON URL.',
    invalid_url: 'Invalid preset URL. Please enter a valid http:// or https:// address.',
    unsupported_protocol: 'Only http:// and https:// URLs are supported.',
    url_credentials_forbidden: 'Preset URLs must not contain embedded usernames or passwords.',
    non_default_port: 'Non-default ports are not allowed in preset URLs.',
    ssrf_blocked: 'Blocked private or local network address for security.',
    response_too_large: 'Remote preset file exceeds the 2 MiB size limit.',
    invalid_json: 'Remote response is not valid JSON.',
    not_json_object: 'Remote preset must be a JSON object.',
    empty_preset: 'Remote preset JSON object is empty.',
    max_depth_exceeded: 'Remote preset exceeds the maximum nesting depth.',
    forbidden_key: 'Remote preset contains unsafe object keys.',
    redirect_limit_exceeded: 'Remote URL redirected too many times.',
    invalid_redirect: 'Remote server returned an invalid redirect response.',
    dns_error: 'Could not resolve remote host DNS.',
    tls_error: 'TLS certificate verification failed for remote host.',
    connection_failed: 'Failed to connect to the remote server.',
};

function defaultContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
}

function createAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (reason !== undefined) err.cause = reason;
    return err;
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function validatePresetShape(root) {
    if (!isPlainObject(root)) {
        throw new Error(i18n('Preset file must be a JSON object'));
    }
    if (Object.getOwnPropertyNames(root).length === 0) {
        throw new Error(i18n('Remote preset JSON object is empty.'));
    }
    const stack = [{ node: root, depth: 1 }];
    while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (depth > MAX_JSON_DEPTH) {
            throw new Error(i18n('Remote preset exceeds the maximum nesting depth.'));
        }
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) {
                const item = node[i];
                if (item !== null && typeof item === 'object') {
                    stack.push({ node: item, depth: depth + 1 });
                }
            }
            continue;
        }
        if (!isPlainObject(node)) {
            throw new Error(i18n('Preset file must be a JSON object'));
        }
        for (const key of Object.getOwnPropertyNames(node)) {
            if (FORBIDDEN_KEYS.has(key)) {
                throw new Error(i18n('Remote preset contains unsafe object keys.'));
            }
            const child = node[key];
            if (child !== null && typeof child === 'object') {
                stack.push({ node: child, depth: depth + 1 });
            }
        }
    }
}

function utf8ByteLength(text) {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(text).byteLength;
    }
    if (typeof Blob !== 'undefined') {
        return new Blob([text]).size;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
                continue;
            }
            bytes += 3;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/**
 * Translate a backend `POST /api/presets/import-url` error code into a localized UI string.
 * Never falls back to raw untranslated backend English text.
 *
 * @param {string} code
 * @param {{ status?: number }} [extra]
 * @returns {string}
 */
export function translateImportErrorCode(code, extra = {}) {
    const norm = String(code || '').trim();
    if (norm === 'upstream_http_error') {
        const status = Number(extra?.status);
        if (Number.isFinite(status) && status > 0) {
            return i18nFormat('Remote server returned HTTP ${0}.', status);
        }
        return i18n('Remote server returned an HTTP error.');
    }
    const key = IMPORT_ERROR_KEYS[norm];
    return key ? i18n(key) : i18n('Failed to import preset from URL.');
}

/**
 * Validate, strip connection credentials, confirm overwrite if needed, and save
 * a parsed preset object directly into the OpenAI preset library with `{ select: false }`.
 *
 * @param {string} name
 * @param {object} presetObj
 * @param {{
 *   context?: object,
 *   signal?: AbortSignal,
 *   listNames?: () => string[],
 *   savePreset?: (name: string, body: object, opts: { select: false }) => Promise<any>,
 *   confirmOverwrite?: ((name: string) => Promise<boolean>) | null,
 * }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function importPresetObjectToLibrary(name, presetObj, {
    context = defaultContext(),
    signal = undefined,
    listNames = null,
    savePreset = null,
    confirmOverwrite = (targetName) => confirmPresetOverwrite(targetName, context),
} = {}) {
    if (signal?.aborted) {
        throw createAbortError(signal.reason);
    }
    validatePresetShape(presetObj);

    const cleanName = String(name || '').trim() || String(presetObj?.name || '').trim();
    if (!cleanName) {
        throw new Error(i18n('Preset name cannot be empty'));
    }
    if (isAnyBuiltinPresetRefSyntax(cleanName) || isCurrentPresetSentinel(cleanName)) {
        throw new Error(i18n('This preset name is reserved by Luker'));
    }

    const manager = context?.getPresetManager?.('openai');
    const saveFn = typeof savePreset === 'function'
        ? savePreset
        : (typeof manager?.savePreset === 'function' ? manager.savePreset.bind(manager) : null);
    if (!saveFn) {
        throw new Error(i18n('OpenAI preset manager is unavailable.'));
    }

    const existingNames = typeof listNames === 'function'
        ? listNames()
        : (typeof manager?.getAllPresets === 'function' ? manager.getAllPresets() : []);
    const targetLower = cleanName.toLowerCase();
    const exists = Array.isArray(existingNames)
        && existingNames.some(n => String(n ?? '').trim().toLowerCase() === targetLower);
    if (exists && typeof confirmOverwrite === 'function') {
        const proceed = await confirmOverwrite(cleanName);
        if (signal?.aborted) {
            throw createAbortError(signal.reason);
        }
        if (!proceed) return { saved: false, name: cleanName };
    }

    if (signal?.aborted) {
        throw createAbortError(signal.reason);
    }

    const cleanBody = stripOpenAIConnectionFieldsFromPreset(presetObj);
    cleanBody.name = cleanName;

    const saveRes = await saveFn(cleanName, cleanBody, { select: false });
    if (saveRes === false || saveRes?.ok === false || saveRes?.saved === false) {
        throw new Error(String(saveRes?.error || i18n('Failed to save the preset')));
    }
    return { saved: true, name: cleanName };
}

/**
 * Parse a local `.json` preset file, validate UTF-8 byte length <= 2 MiB, and
 * import it cleanly without changing the active main preset.
 *
 * @param {string} fileName
 * @param {string} rawText
 * @param {object} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function importPresetJsonFileToLibrary(fileName, rawText, opts = {}) {
    const str = typeof rawText === 'string' ? rawText.trim() : '';
    if (!str) {
        throw new Error(i18n('Preset file is empty'));
    }
    const byteLength = Number.isFinite(opts?.byteLength) ? opts.byteLength : utf8ByteLength(rawText);
    if (byteLength > MAX_LOCAL_PRESET_BYTES) {
        throw new Error(i18n('Preset file exceeds the 2 MiB size limit.'));
    }
    let parsed;
    try {
        parsed = JSON.parse(str);
    } catch {
        throw new Error(i18n('Preset file is not valid JSON'));
    }
    const baseName = String(fileName || '').trim().replace(/\.json$/i, '').trim()
        || String(parsed?.name || '').trim();
    return importPresetObjectToLibrary(baseName, parsed, opts);
}

/**
 * Fetch a remote preset JSON via `POST /api/presets/import-url` with `AbortSignal`
 * and save `data.preset` directly without re-stringifying/re-parsing.
 *
 * @param {string} rawUrl
 * @param {{
 *   context?: object,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   listNames?: () => string[],
 *   savePreset?: (name: string, body: object, opts: { select: false }) => Promise<any>,
 *   confirmOverwrite?: ((name: string) => Promise<boolean>) | null,
 * }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function importPresetFromUrlToLibrary(rawUrl, {
    context = defaultContext(),
    fetchImpl = globalThis.fetch,
    signal = undefined,
    listNames = null,
    savePreset = null,
    confirmOverwrite = (targetName) => confirmPresetOverwrite(targetName, context),
} = {}) {
    if (signal?.aborted) {
        throw createAbortError(signal.reason);
    }
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        throw new Error(translateImportErrorCode('missing_url'));
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(trimmed);
    } catch {
        throw new Error(translateImportErrorCode('invalid_url'));
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(translateImportErrorCode('unsupported_protocol'));
    }
    if (parsedUrl.username !== '' || parsedUrl.password !== '') {
        throw new Error(translateImportErrorCode('url_credentials_forbidden'));
    }
    if (parsedUrl.port !== '') {
        throw new Error(translateImportErrorCode('non_default_port'));
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error(translateImportErrorCode('connection_failed'));
    }

    const baseHeaders = typeof context?.getRequestHeaders === 'function'
        ? context.getRequestHeaders()
        : {};
    let res;
    try {
        res = await fetchImpl('/api/presets/import-url', {
            method: 'POST',
            headers: {
                ...baseHeaders,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ url: trimmed }),
            ...(signal ? { signal } : {}),
        });
    } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            throw err;
        }
        throw new Error(translateImportErrorCode('connection_failed'));
    }

    let data = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }

    if (!res?.ok || !data || data.ok === false) {
        const code = String(data?.code || '').trim();
        throw new Error(translateImportErrorCode(code || 'connection_failed', {
            status: data?.status ?? res?.status,
        }));
    }

    if (!isPlainObject(data.preset)) {
        throw new Error(translateImportErrorCode('not_json_object'));
    }

    const targetName = String(data.name || data.preset?.name || 'Imported Preset').trim();
    return importPresetObjectToLibrary(targetName, data.preset, {
        context,
        signal,
        listNames,
        savePreset,
        confirmOverwrite,
    });
}

function syncDialogTheme(dlg) {
    const host = document.querySelector('.wbench[data-theme], .lw-surface[data-theme]');
    const theme = host?.getAttribute('data-theme');
    if (theme) dlg.setAttribute('data-theme', theme);
}

function openImportFromUrlDialog({ app, importUrl, onRegisterCancel }) {
    if (typeof document === 'undefined') return Promise.resolve({ saved: false, name: '' });
    return new Promise((resolve) => {
        let settled = false;
        let activeController = null;
        let pointerDownInsideForm = false;

        const dlg = h('dialog', {
            class: 'wb-fp-url-dialog lw-surface',
            dataset: { fpUrlDialog: 'true' },
            'aria-label': i18n('Import preset from link'),
        });
        syncDialogTheme(dlg);

        const finish = (val) => {
            if (settled) return;
            settled = true;
            onRegisterCancel?.(null);
            try { if (dlg.open) dlg.close(); } catch { /* ignore */ }
            dlg.remove();
            resolve(val);
        };

        const cancelAndClose = () => {
            activeController?.abort();
            activeController = null;
            finish({ saved: false, name: '' });
        };
        dlg.__wbCancelImport = cancelAndClose;
        onRegisterCancel?.(cancelAndClose);

        const urlInput = h('input', {
            type: 'url',
            class: 'lw-prompt-input wb-fp-url-input',
            placeholder: 'https://raw.githubusercontent.com/.../preset.json',
            'aria-label': i18n('Preset JSON URL'),
            autocomplete: 'off',
            spellcheck: false,
        });
        const errBox = h('div', { class: 'wb-api-error', role: 'alert', hidden: true });
        const cancelBtn = button(i18n('Cancel'), cancelAndClose, { small: true, ghost: true });
        cancelBtn.dataset.fpUrlCancel = 'true';

        const submitBtn = button(i18n('Import to preset library'), () => void handleSubmit(), {
            iconName: 'download',
            small: true,
            primary: true,
            className: 'wb-fp-url-submit',
        });

        const setSubmitLabel = (label) => {
            const span = submitBtn.querySelector('span');
            if (span) span.textContent = label;
            else submitBtn.textContent = label;
        };

        async function handleSubmit() {
            if (activeController) return;
            const val = urlInput.value.trim();
            if (!val) {
                errBox.textContent = translateImportErrorCode('missing_url');
                errBox.hidden = false;
                urlInput.focus();
                return;
            }
            const controller = new AbortController();
            activeController = controller;
            errBox.hidden = true;
            errBox.textContent = '';
            urlInput.disabled = true;
            // Cancel remains enabled so users can abort hanging remote fetches mid-flight.
            submitBtn.disabled = true;
            setSubmitLabel(i18n('Importing…'));
            try {
                const res = await importUrl(val, { signal: controller.signal });
                if (controller.signal.aborted || settled) return;
                if (res?.saved) {
                    app?.toast?.(i18nFormat('Imported to preset library as "${0}" (main preset unchanged)', res.name));
                }
                finish(res || { saved: false, name: '' });
            } catch (err) {
                if (controller.signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || settled) {
                    return;
                }
                errBox.textContent = String(err?.message || err);
                errBox.hidden = false;
                activeController = null;
                urlInput.disabled = false;
                submitBtn.disabled = false;
                setSubmitLabel(i18n('Import to preset library'));
                urlInput.focus();
            }
        }

        const form = h('form', {
            class: 'wb-fp-url-form',
            onSubmit: (e) => {
                e.preventDefault();
                void handleSubmit();
            },
        },
        h('div', { class: 'wb-fp-url-head' },
            h('h3', { class: 'wb-h2', text: i18n('Import preset from link') })),
        h('div', { class: 'wb-fp-url-body' },
            h('label', { class: 'wb-fp-url-label', text: i18n('Preset JSON URL') }),
            urlInput,
            h('div', { class: 'wb-note', text: i18n('Supports direct .json URLs and GitHub file links. Saved to your preset library without changing your active main chat preset.') }),
            errBox),
        h('div', { class: 'wb-fp-url-foot' }, cancelBtn, submitBtn));

        dlg.addEventListener('mousedown', (e) => {
            pointerDownInsideForm = e.target !== dlg;
        });
        dlg.addEventListener('click', (e) => {
            const startedInside = pointerDownInsideForm;
            pointerDownInsideForm = false;
            if (e.target === dlg && !startedInside) cancelAndClose();
        });
        dlg.addEventListener('cancel', (e) => {
            e.preventDefault();
            cancelAndClose();
        });
        dlg.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !e.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                cancelAndClose();
            }
        });

        put(dlg, form);
        document.body.appendChild(dlg);
        if (typeof dlg.showModal === 'function') {
            try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); }
        } else {
            dlg.setAttribute('open', '');
        }
        urlInput.focus();
    });
}

function readFileText(file) {
    if (typeof file?.text === 'function') {
        return file.text();
    }
    if (typeof FileReader !== 'undefined') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ''));
            reader.onerror = () => reject(reader.error || new Error(i18n('Failed to read file')));
            reader.readAsText(file);
        });
    }
    return Promise.reject(new Error(i18n('File reading is unavailable.')));
}

function pickLocalPresetFile({ app, importFile }) {
    if (typeof document === 'undefined') return Promise.resolve({ saved: false, name: '' });
    for (const stale of document.querySelectorAll('input[data-wb-fp-file-input="true"]')) {
        stale.remove();
    }
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.style.display = 'none';
        input.dataset.wbFpFileInput = 'true';
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            input.remove();
            resolve(val);
        };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            input.remove();
            reject(err);
        };
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) {
                finish({ saved: false, name: '' });
                return;
            }
            try {
                if (Number.isFinite(file.size) && file.size > MAX_LOCAL_PRESET_BYTES) {
                    throw new Error(i18n('Preset file exceeds the 2 MiB size limit.'));
                }
                const text = await readFileText(file);
                const res = await importFile(file.name, text, { byteLength: file.size });
                if (res?.saved) {
                    app?.toast?.(i18nFormat('Imported to preset library as "${0}" (main preset unchanged)', res.name));
                }
                finish(res || { saved: false, name: '' });
            } catch (err) {
                fail(err);
            }
        }, { once: true });
        input.addEventListener('cancel', () => finish({ saved: false, name: '' }), { once: true });
        document.body.appendChild(input);
        input.click();
    });
}

function defaultListLibraryNames(app) {
    if (typeof app?.listOpenAIPresetNames === 'function') {
        return app.listOpenAIPresetNames();
    }
    if (typeof app?.source?.listOpenAIPresetNames === 'function') {
        return app.source.listOpenAIPresetNames();
    }
    const ctx = defaultContext();
    try {
        const names = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
        return Array.isArray(names) ? names.map(n => String(n ?? '').trim()).filter(Boolean) : [];
    } catch {
        return [];
    }
}

function defaultSavePreset(app) {
    if (typeof app?.saveOpenAIPreset === 'function') {
        return (name, body, opts) => app.saveOpenAIPreset(name, body, opts);
    }
    if (typeof app?.source?.saveOpenAIPreset === 'function') {
        return (name, body, opts) => app.source.saveOpenAIPreset(name, body, opts);
    }
    return null;
}

export function isBuiltinPresetImported(meta, libraryNames = []) {
    const target = String(meta?.defaultCopyName || '').trim().toLowerCase();
    if (!target) return false;
    return (Array.isArray(libraryNames) ? libraryNames : [])
        .some(name => String(name ?? '').trim().toLowerCase() === target);
}

function defaultRoleLabel(metaId) {
    if (metaId === 'agent-director') return i18n('Director default');
    if (metaId === 'plugin-only') return i18n('Tools default');
    return '';
}

/**
 * Render Section 3 ("Feature presets") with ONLY the 2 built-in virtual presets,
 * Local JSON upload, and cancellable URL import.
 *
 * @param {object} app
 * @param {object} [options]
 */
export function createFeaturePresetsSection(app, {
    listMetas = listBuiltinPresetMetas,
    listLibraryNames = () => defaultListLibraryNames(app),
    savePreset = defaultSavePreset(app),
    confirmOverwrite = undefined,
    openViewer = openBuiltinPresetViewer,
    copyToLibrary = copyBuiltinPresetToLibrary,
    importFile = null,
    importUrl = null,
    openDerivation = openPresetDerivation,
    onImported = null,
} = {}) {
    const el = h('section', { class: 'wb-api-sec wb-fp-sec', dataset: { apiSection: 'feature-presets' } });
    let busyId = '';
    let viewingRef = '';
    let activeDialogCancel = null;

    const getOverwriteHandler = () => (
        confirmOverwrite !== undefined
            ? confirmOverwrite
            : (targetName) => confirmPresetOverwrite(targetName, defaultContext())
    );

    const runImportFile = (fileName, rawText, extraOpts = {}) => {
        if (typeof importFile === 'function') {
            return importFile(fileName, rawText, extraOpts);
        }
        return importPresetJsonFileToLibrary(fileName, rawText, {
            listNames: listLibraryNames,
            savePreset,
            confirmOverwrite: getOverwriteHandler(),
            ...extraOpts,
        });
    };

    const runImportUrl = (rawUrl, extraOpts = {}) => {
        if (typeof importUrl === 'function') {
            return importUrl(rawUrl, extraOpts);
        }
        return importPresetFromUrlToLibrary(rawUrl, {
            listNames: listLibraryNames,
            savePreset,
            confirmOverwrite: getOverwriteHandler(),
            ...extraOpts,
        });
    };

    function readMetas() {
        try {
            const list = listMetas();
            return Array.isArray(list) ? list.filter(m => m && m.ref) : [];
        } catch {
            return [];
        }
    }

    function presetTitle(meta) {
        return meta.titleKey ? i18n(meta.titleKey) : meta.defaultCopyName || meta.id;
    }

    async function handleView(meta) {
        if (viewingRef) return;
        viewingRef = meta.ref;
        if (el.isConnected) paint();
        try {
            await openViewer(meta.ref, {
                deriveMode: meta.defaultDeriveMode,
                translate: i18n,
                onCopied: (name) => {
                    onImported?.(name);
                    if (el.isConnected) paint();
                },
            });
        } catch (err) {
            app?.toast?.(String(err?.message || err), { error: true });
        } finally {
            viewingRef = '';
            if (el.isConnected) paint();
        }
    }

    async function handleImport(meta) {
        if (busyId) return;
        const names = listLibraryNames();
        const targetName = isBuiltinPresetImported(meta, names)
            ? suggestCopyName(meta.defaultCopyName, names, i18n)
            : meta.defaultCopyName;
        busyId = meta.id;
        paint();
        try {
            const res = await copyToLibrary(meta.ref, targetName, {
                confirmOverwrite: getOverwriteHandler(),
            });
            if (res?.saved) {
                app?.toast?.(i18nFormat('Imported to preset library as "${0}" (main preset unchanged)', res.name));
                onImported?.(res.name);
            }
        } catch (err) {
            app?.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyId = '';
            if (el.isConnected) paint();
        }
    }

    function buildImportButtons() {
        const localBtn = button(i18n('Upload local .json'), async () => {
            try {
                const res = await pickLocalPresetFile({ app, importFile: runImportFile });
                if (res?.saved && res.name) {
                    onImported?.(res.name);
                    if (el.isConnected) paint();
                }
            } catch (err) {
                app?.toast?.(String(err?.message || err), { error: true });
            }
        }, { iconName: 'upload', small: true, ghost: true });
        localBtn.dataset.fpAction = 'upload-local';

        const urlBtn = button(i18n('Import from link'), async () => {
            try {
                const res = await openImportFromUrlDialog({
                    app,
                    importUrl: runImportUrl,
                    onRegisterCancel: (fn) => { activeDialogCancel = fn; },
                });
                if (res?.saved && res.name) {
                    onImported?.(res.name);
                    if (el.isConnected) paint();
                }
            } catch (err) {
                app?.toast?.(String(err?.message || err), { error: true });
            }
        }, { iconName: 'globe', small: true, ghost: true });
        urlBtn.dataset.fpAction = 'import-url';

        const deriveBtn = button(i18n('Derive from an existing preset'), async () => {
            try {
                await openDerivation('jailbreak-only', { referencePreset: BUILTIN_PRESET_REFS.pluginOnly });
                onImported?.();
                if (el.isConnected) paint();
            } catch (err) {
                app?.toast?.(String(err?.message || err), { error: true });
            }
        }, { iconName: 'fork', small: true, ghost: true });
        deriveBtn.dataset.fpAction = 'derive-existing';

        return h('div', { class: 'wb-fp-sources' }, localBtn, urlBtn, deriveBtn);
    }

    function paint() {
        clear(el);
        const metas = readMetas();
        const libraryNames = listLibraryNames();

        const rows = metas.map((meta) => {
            const imported = isBuiltinPresetImported(meta, libraryNames);
            const roleLabel = defaultRoleLabel(meta.id);
            const isBusy = busyId === meta.id;
            const isViewing = viewingRef === meta.ref;

            const importedTag = imported ? pillTag(i18n('Imported'), 'ok') : null;
            if (importedTag) importedTag.dataset.fpImported = 'true';

            const viewBtn = button(
                isViewing ? i18n('Reading data…') : i18n('View'),
                () => { void handleView(meta); },
                { iconName: 'eye', small: true, ghost: true, disabled: Boolean(viewingRef) },
            );
            viewBtn.dataset.fpAction = 'view';

            const importLabel = isBusy
                ? i18n('Importing…')
                : (imported ? i18n('Import another copy') : i18n('Import to preset library'));
            const importBtn = button(importLabel, () => { void handleImport(meta); }, {
                iconName: 'download',
                small: true,
                primary: !imported,
                ghost: imported,
                disabled: Boolean(busyId),
            });
            importBtn.dataset.fpAction = 'import';

            return h('div', {
                class: `wb-fp-row ${imported ? 'is-imported' : ''}`.trim(),
                dataset: { presetId: meta.id },
            },
            h('div', { class: 'wb-fp-row-main' },
                h('div', { class: 'wb-fp-row-head' },
                    h('span', { class: 'wb-fp-row-name', text: presetTitle(meta) }),
                    roleLabel ? h('span', { class: 'wb-fp-role-tag', text: roleLabel }) : null,
                    importedTag),
                meta.descriptionKey
                    ? h('div', { class: 'wb-note', text: i18n(meta.descriptionKey) })
                    : null),
            h('div', { class: 'wb-fp-row-acts' }, viewBtn, importBtn));
        });

        put(el,
            h('div', { class: 'wb-api-sec-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Feature presets') }),
                    helpButton(i18n('Feature presets'), () => [
                        i18n('Import clean built-in presets, local JSON files, or remote JSON links into your preset library.'),
                        i18n('Connection credentials are stripped automatically and your active main chat preset never changes.'),
                    ])),
                buildImportButtons()),
            h('div', { class: 'wb-fp-list' }, rows));
    }

    const cancelActiveDialog = () => {
        activeDialogCancel?.();
        activeDialogCancel = null;
    };

    paint();
    return {
        el,
        refresh: paint,
        hide: cancelActiveDialog,
        destroy: cancelActiveDialog,
    };
}
