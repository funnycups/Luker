// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 「API 设置与功能预设」页里的「功能预设」区块（奶人版 & 高级版共用）：
//   - 把 Luker 内置预设（清单来自 lib/builtin-presets.js 的 listBuiltinPresetMetas）导入到用户的预设库；
//   - 支持上传本地 .json 预设文件导入到 OpenAI 预设库（严格 select: false，绝不切换当前主聊天预设）；
//   - 每行：名称 + 默认用途轻徽标 + 「已导入」状态 + 查看 / 导入到预设库；
//   - 顶部导入来源由 PRESET_IMPORT_SOURCES 注册表驱动，所有展示出的按钮均为真实可用功能，不放灰色假占位。

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import { button, helpButton, pillTag } from '../ui/components.js';
import {
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
    listBuiltinPresetMetas,
} from '../../../lib/builtin-presets.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../../lib/openai-preset-fields.js';
import {
    confirmPresetOverwrite,
    copyBuiltinPresetToLibrary,
    openBuiltinPresetViewer,
} from '../../../lens-shared/preset-examples.js';
import { suggestCopyName } from '../../../lens-shared/builtin-preset-viewer.js';

const MAX_UPLOAD_PRESET_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function defaultContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
}

function hasUnsafeKeys(val, depth = 0) {
    if (depth > 32) return true;
    if (!val || typeof val !== 'object') return false;
    if (Array.isArray(val)) return val.some(item => hasUnsafeKeys(item, depth + 1));
    for (const key of Object.keys(val)) {
        if (FORBIDDEN_KEYS.has(key)) return true;
        if (hasUnsafeKeys(val[key], depth + 1)) return true;
    }
    return false;
}

/**
 * 将本地 .json 预设文件清洗后导入到用户 OpenAI 预设库，绝不切换当前生效的主聊天预设。
 * @param {string} fileName 文件名（自动去掉 .json 后缀作为预设名）
 * @param {string} rawText JSON 原文
 * @param {{ context?: object, confirmOverwrite?: ((name: string) => Promise<boolean>) | null }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function importPresetJsonFileToLibrary(fileName, rawText, {
    context = defaultContext(),
    confirmOverwrite = confirmPresetOverwrite,
} = {}) {
    const str = typeof rawText === 'string' ? rawText.trim() : '';
    if (!str) {
        throw new Error(i18n('Preset file is empty'));
    }
    if (str.length > MAX_UPLOAD_PRESET_BYTES) {
        throw new Error(i18n('Preset file is too large'));
    }
    let parsed;
    try {
        parsed = JSON.parse(str);
    } catch {
        throw new Error(i18n('Preset file is not valid JSON'));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasUnsafeKeys(parsed)) {
        throw new Error(i18n('Preset file must be a JSON object'));
    }

    const baseName = String(fileName || '').trim().replace(/\.json$/i, '').trim()
        || String(parsed.name || '').trim();
    if (!baseName) {
        throw new Error(i18n('Preset name cannot be empty'));
    }
    if (isAnyBuiltinPresetRefSyntax(baseName) || isCurrentPresetSentinel(baseName)) {
        throw new Error(i18n('This preset name is reserved by Luker'));
    }

    const manager = context?.getPresetManager?.('openai');
    if (!manager || typeof manager.savePreset !== 'function') {
        throw new Error(i18n('OpenAI preset manager is unavailable.'));
    }

    const existingNames = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    const targetLower = baseName.toLowerCase();
    const exists = Array.isArray(existingNames)
        && existingNames.some(n => String(n ?? '').trim().toLowerCase() === targetLower);
    if (exists && typeof confirmOverwrite === 'function') {
        const proceed = await confirmOverwrite(baseName);
        if (!proceed) return { saved: false, name: baseName };
    }

    const cleanBody = typeof context?.openai?.stripPresetConnectionFields === 'function'
        ? context.openai.stripPresetConnectionFields(parsed)
        : stripOpenAIConnectionFieldsFromPreset(parsed);
    cleanBody.name = baseName;

    // 严格传 select: false，仅入库供插件/用户选用，绝不覆盖当前主聊天预设
    await manager.savePreset(baseName, cleanBody, { select: false });
    return { saved: true, name: baseName };
}

/**
 * 通过后端安全代理接口从远端 URL 拉取预设 JSON 并导入到 OpenAI 预设库（严格 select: false 不切主聊天预设）。
 * @param {string} rawUrl
 * @param {{
 *   context?: object,
 *   fetchImpl?: typeof fetch,
 *   confirmOverwrite?: ((name: string) => Promise<boolean>) | null,
 * }} [opts]
 * @returns {Promise<{ saved: boolean, name: string }>}
 */
export async function importPresetFromUrlToLibrary(rawUrl, {
    context = defaultContext(),
    fetchImpl = globalThis.fetch,
    confirmOverwrite = confirmPresetOverwrite,
} = {}) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        throw new Error(i18n('Preset URL cannot be empty.'));
    }
    let parsedUrl;
    try {
        parsedUrl = new URL(trimmed);
    } catch {
        throw new Error(i18n('Invalid preset URL. Please include http:// or https://.'));
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error(i18n('Invalid preset URL. Please include http:// or https://.'));
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error(i18n('Failed to fetch preset from URL.'));
    }

    const baseHeaders = typeof context?.getRequestHeaders === 'function'
        ? context.getRequestHeaders()
        : {};
    const res = await fetchImpl('/api/presets/import-url', {
        method: 'POST',
        headers: {
            ...baseHeaders,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: trimmed }),
    });

    let data = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }
    if (!res.ok || data?.ok === false || !data?.preset || typeof data.preset !== 'object') {
        const msg = String(data?.error || '').trim();
        throw new Error(msg ? i18n(msg) : i18n('Failed to fetch preset from URL.'));
    }

    const suggestedName = String(data.suggestedName || data.preset?.name || 'Imported Preset').trim();
    return await importPresetJsonFileToLibrary(
        `${suggestedName}.json`,
        JSON.stringify(data.preset),
        { context, confirmOverwrite },
    );
}

function syncDialogTheme(dlg) {
    const host = document.querySelector('.wbench[data-theme], .lw-surface[data-theme]');
    const theme = host?.getAttribute('data-theme');
    if (theme) dlg.setAttribute('data-theme', theme);
}

function openImportFromUrlDialog({ app, importUrl }) {
    if (typeof document === 'undefined') return Promise.resolve({ saved: false, name: '' });
    return new Promise((resolve) => {
        let settled = false;
        let busy = false;
        const dlg = h('dialog', {
            class: 'wb-fp-url-dialog lw-surface',
            dataset: { fpUrlDialog: 'true' },
            'aria-label': i18n('Import preset from link'),
        });
        syncDialogTheme(dlg);

        const finish = (val) => {
            if (settled) return;
            settled = true;
            try { if (dlg.open) dlg.close(); } catch { /* ignore */ }
            dlg.remove();
            resolve(val);
        };

        const urlInput = h('input', {
            type: 'url',
            class: 'lw-prompt-input wb-fp-url-input',
            placeholder: 'https://raw.githubusercontent.com/.../preset.json',
            'aria-label': i18n('Preset JSON URL'),
            autocomplete: 'off',
            spellcheck: false,
        });
        const errBox = h('div', { class: 'wb-api-error', role: 'alert', hidden: true });
        const cancelBtn = button(i18n('Cancel'), () => {
            if (!busy) finish({ saved: false, name: '' });
        }, { small: true, ghost: true });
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
            if (busy) return;
            const val = urlInput.value.trim();
            if (!val) {
                errBox.textContent = i18n('Preset URL cannot be empty.');
                errBox.hidden = false;
                urlInput.focus();
                return;
            }
            busy = true;
            errBox.hidden = true;
            errBox.textContent = '';
            urlInput.disabled = true;
            cancelBtn.disabled = true;
            submitBtn.disabled = true;
            setSubmitLabel(i18n('Importing…'));
            try {
                const res = await importUrl(val);
                if (res?.saved) {
                    app?.toast?.(i18nFormat('Imported to preset library as "${0}" (main preset unchanged)', res.name));
                }
                finish(res || { saved: false, name: '' });
            } catch (err) {
                errBox.textContent = String(err?.message || err);
                errBox.hidden = false;
                busy = false;
                urlInput.disabled = false;
                cancelBtn.disabled = false;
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

        dlg.addEventListener('click', (e) => {
            if (e.target === dlg && !busy) finish({ saved: false, name: '' });
        });
        dlg.addEventListener('cancel', (e) => {
            if (busy) {
                e.preventDefault();
                return;
            }
            finish({ saved: false, name: '' });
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
            reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
            reader.readAsText(file);
        });
    }
    return Promise.reject(new Error('File reading is unavailable.'));
}

function pickLocalPresetFile({ app, importFile }) {
    if (typeof document === 'undefined') return Promise.resolve({ saved: false, name: '' });
    // 清理之前未触发 cancel 而可能残留的隐藏文件输入框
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
        const cleanup = () => {
            input.remove();
        };
        const finish = (val) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
        };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) {
                finish({ saved: false, name: '' });
                return;
            }
            try {
                const text = await readFileText(file);
                const res = await importFile(file.name, text);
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

/**
 * 额外导入来源注册表。`run(ctx)` 存在即视为可用；`ctx` = { app, refresh, importFile }。
 * 仅注册真实可用的来源，不放无法点击的灰色占位按钮。
 */
export const PRESET_IMPORT_SOURCES = Object.freeze([
    Object.freeze({
        id: 'url',
        label: () => i18n('Import from link'),
        iconName: 'globe',
        run: ({ app, importUrl }) => openImportFromUrlDialog({ app, importUrl }),
    }),
    Object.freeze({
        id: 'file',
        label: () => i18n('Upload preset file'),
        iconName: 'upload',
        run: ({ app, importFile }) => pickLocalPresetFile({ app, importFile }),
    }),
]);

function defaultListLibraryNames() {
    const ctx = defaultContext();
    try {
        const names = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
        return Array.isArray(names) ? names.map(n => String(n ?? '').trim()).filter(Boolean) : [];
    } catch {
        return [];
    }
}

/** 内置预设是否已在用户预设库里（按默认副本名，大小写不敏感）。 */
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
 * @param {object} app
 * @param {{
 *   listMetas?: () => ReadonlyArray<{ id: string, ref: string, defaultCopyName: string, defaultDeriveMode: string, titleKey: string, descriptionKey: string }>,
 *   listLibraryNames?: () => string[],
 *   openViewer?: typeof openBuiltinPresetViewer,
 *   copyToLibrary?: typeof copyBuiltinPresetToLibrary,
 *   importFile?: typeof importPresetJsonFileToLibrary,
 *   importUrl?: typeof importPresetFromUrlToLibrary,
 *   sources?: typeof PRESET_IMPORT_SOURCES,
 *   onImported?: (name: string) => void,
 * }} [deps]
 */
export function createFeaturePresetsSection(app, {
    listMetas = listBuiltinPresetMetas,
    listLibraryNames = defaultListLibraryNames,
    openViewer = openBuiltinPresetViewer,
    copyToLibrary = copyBuiltinPresetToLibrary,
    importFile = importPresetJsonFileToLibrary,
    importUrl = importPresetFromUrlToLibrary,
    sources = PRESET_IMPORT_SOURCES,
    onImported = null,
} = {}) {
    const el = h('section', { class: 'wb-api-sec wb-fp-sec', dataset: { apiSection: 'feature-presets' } });
    let busyId = '';
    let viewingRef = '';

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
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            viewingRef = '';
            if (el.isConnected) paint();
        }
    }

    async function handleImport(meta) {
        if (busyId) return;
        const names = listLibraryNames();
        // 已导入过：自动改名再导一份（不覆盖用户可能改过的那份）；否则用默认名，撞名时由 copyToLibrary 自带的确认框决定是否覆盖
        const targetName = isBuiltinPresetImported(meta, names)
            ? suggestCopyName(meta.defaultCopyName, names, i18n)
            : meta.defaultCopyName;
        busyId = meta.id;
        paint();
        try {
            const res = await copyToLibrary(meta.ref, targetName);
            if (res?.saved) {
                app.toast?.(i18nFormat('Imported to preset library as "${0}" (main preset unchanged)', res.name));
                onImported?.(res.name);
            }
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyId = '';
            if (el.isConnected) paint();
        }
    }

    function buildSourceButtons() {
        return (Array.isArray(sources) ? sources : []).map((src) => {
            const ready = typeof src.run === 'function';
            const label = src.label();
            const btn = button(label, ready ? async () => {
                try {
                    const res = await src.run({
                        app,
                        refresh: () => { if (el.isConnected) paint(); },
                        importFile,
                        importUrl,
                    });
                    if (res && typeof res === 'object' && res.saved && res.name) {
                        onImported?.(res.name);
                    }
                } catch (err) {
                    app.toast?.(String(err?.message || err), { error: true });
                }
                if (el.isConnected) paint();
            } : null, {
                iconName: src.iconName,
                small: true,
                disabled: !ready,
                title: ready ? label : i18n('Coming soon'),
            });
            return h('span', {
                class: 'wb-fp-src',
                title: ready ? null : i18n('Coming soon'),
                dataset: { importSource: src.id, ready: String(ready) },
            }, btn);
        });
    }

    function paint() {
        clear(el);
        const metas = readMetas();
        const names = listLibraryNames();

        const head = h('div', { class: 'wb-api-sec-head' },
            h('div', { class: 'wb-title-with-help' },
                h('h2', { class: 'wb-h2', text: i18n('Feature presets') }),
                helpButton(i18n('Feature presets'), () => [
                    i18n('Built-in presets are already active by default (Tools use plugin-only, Director uses agent-director). You only need to import or upload a copy if you want to tweak prompts or handle model refusals.'),
                    ...metas.map(m => ({ label: presetTitle(m), text: m.descriptionKey ? i18n(m.descriptionKey) : '' })),
                    i18n('Imported or uploaded presets are saved to your preset library without switching your active main chat preset. Select them in Quick assignment or per-feature settings above when needed.'),
                    i18n('If a preset with the same name already exists, you will be asked before it is overwritten. Importing again creates a renamed copy.'),
                ])),
            h('div', { class: 'wb-fp-sources' }, buildSourceButtons()));

        const rows = metas.map((meta) => {
            const imported = isBuiltinPresetImported(meta, names);
            const isBusy = busyId === meta.id;
            const isViewing = viewingRef === meta.ref;
            const roleTag = defaultRoleLabel(meta.id);
            return h('div', {
                class: `wb-fp-row ${imported ? 'is-imported' : ''}`.trim(),
                dataset: { builtinPreset: meta.id, imported: String(imported) },
            },
            h('div', { class: 'wb-fp-row-main' },
                h('div', { class: 'wb-fp-row-head' },
                    h('span', { class: 'wb-fp-row-name', text: presetTitle(meta) }),
                    roleTag ? h('span', { class: 'wb-fp-role-tag', text: roleTag }) : null,
                    imported ? pillTag(i18n('Imported'), 'ok') : null)),
            h('div', { class: 'wb-fp-row-acts' },
                button(i18n('View'), () => handleView(meta), {
                    iconName: 'eye',
                    small: true,
                    ghost: true,
                    disabled: isBusy || isViewing || Boolean(viewingRef),
                    className: 'wb-fp-view',
                }),
                button(isBusy ? i18n('Importing…') : i18n('Import to preset library'), () => handleImport(meta), {
                    iconName: 'download',
                    small: true,
                    primary: !imported,
                    disabled: Boolean(busyId),
                    className: 'wb-fp-import',
                })));
        });

        put(el, head, h('div', { class: 'wb-fp-list' }, rows));
    }

    return { el, paint };
}
