// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版预设包 · 公共高颜值导入/导出弹窗 & 社区自定义预设卡片区
// 供工作台奶人首页（总体整包）、记忆图奶人版（独立包）、编排奶人版（独立包）共同复用。

import { h, clear, put } from './util.js';
import {
    PRESET_PACK_SCHEMA_VERSION,
    BUNDLE_MODULE_KINDS,
    validatePresetPack,
    buildPresetPackFromContextAsync,
    listReferencedFeaturePresetsForExport,
    applyPresetPackToContext,
    listCustomPresetPacks,
    saveCustomPresetPack,
    deleteCustomPresetPack,
    getActiveCustomPackId,
    summarizePresetPack,
    buildPresetPackFilename,
    serializePresetPack,
} from '../lib/preset-pack.js';

const CSS_LINK_ID = 'luker-lens-shared-preset-pack-css';

const i18n = (text) => globalThis.Luker?.getContext?.()?.translate?.(text) ?? String(text ?? '');
const i18nFormat = (text, ...args) => {
    let out = i18n(text);
    args.forEach((val, idx) => {
        out = out.replaceAll(`\${${idx}}`, String(val ?? ''));
    });
    return out;
};

/** 幂等注入 preset-pack.css，确保所有入口样式自动就绪。 */
export function ensurePresetPackStyles(doc = globalThis.document) {
    if (!doc?.head) return;
    if (doc.getElementById(CSS_LINK_ID) || doc.querySelector('link[href*="lens-shared/preset-pack.css"]')) {
        return;
    }
    const link = doc.createElement('link');
    link.id = CSS_LINK_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./preset-pack.css', import.meta.url).href;
    doc.head.appendChild(link);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
    upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
    download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
    shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M9 12l2 2 4-4'],
    copy: ['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
    trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
    x: ['M18 6L6 18', 'M6 6l12 12'],
    package: ['M16.5 9.4l-9-5.19', 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z', 'M3.27 6.96L12 12.01l8.73-5.05', 'M12 22.08V12'],
};

function ppIcon(name, size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of (ICON_PATHS[name] || ICON_PATHS.package)) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    }
    return svg;
}

const KIND_TONES = {
    bundle: 'var(--lw-accent, #3fd0b4)',
    memory: 'var(--wb-t-memory, #5aa9ff)',
    orchestrator: 'var(--wb-t-orch, #c084fc)',
    search: 'var(--wb-t-other, #38bdf8)',
    image: 'var(--wb-t-sd, #f59e0b)',
};

function kindLabel(kind) {
    if (kind === 'bundle') return i18n('Full bundle');
    if (kind === 'memory') return i18n('Memory Graph');
    if (kind === 'orchestrator') return i18n('Orchestration Boost');
    if (kind === 'search') return i18n('Web Search');
    if (kind === 'image') return i18n('Drawing Studio');
    if (kind === 'feature-presets') return i18n('Feature presets');
    return String(kind || '');
}

function triggerJsonDownload(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(text) {
    if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
    }
    return false;
}

function detectActiveTheme(doc = globalThis.document) {
    const host = doc?.querySelector?.('.wbench[data-theme], .mlens[data-theme], .olens[data-theme]');
    const raw = host?.getAttribute?.('data-theme');
    if (raw === 'light' || raw === 'dark') return raw;
    return globalThis.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
}

function mountModalDialog(dlg, doc = globalThis.document) {
    const prevFocus = doc?.activeElement;
    for (const existing of doc.querySelectorAll('dialog.lw-pp-dialog')) {
        try {
            if (typeof existing.close === 'function' && existing.open) existing.close();
        } catch { /* ignore */ }
        existing.remove();
    }
    dlg.classList.add('lw-surface');
    dlg.setAttribute('data-theme', detectActiveTheme(doc));
    doc.body.appendChild(dlg);
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        try {
            if (typeof dlg.close === 'function' && dlg.open) dlg.close();
        } catch { /* ignore */ }
        dlg.remove();
        if (prevFocus && prevFocus !== doc?.body && prevFocus.isConnected && typeof prevFocus.focus === 'function') {
            try {
                prevFocus.focus({ preventScroll: true });
            } catch {
                prevFocus.focus();
            }
        }
    };
    dlg.addEventListener('click', (event) => {
        if (event.target === dlg) close();
    });
    dlg.addEventListener('cancel', (event) => {
        event.preventDefault();
        close();
    });
    dlg.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    });
    if (typeof dlg.showModal === 'function') {
        try {
            dlg.showModal();
        } catch {
            dlg.setAttribute('open', '');
        }
    } else {
        dlg.setAttribute('open', '');
    }
    if (!dlg.contains(doc?.activeElement)) {
        const firstFocusable = dlg.querySelector('input:not([hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])');
        if (typeof firstFocusable?.focus === 'function') {
            try {
                firstFocusable.focus({ preventScroll: true });
            } catch {
                firstFocusable.focus();
            }
        }
    }
    return close;
}

// ---------------------------------------------------------------------------
// 1. 导出预设包弹窗（总体整包 / 单模块独立包）
// ---------------------------------------------------------------------------

/**
 * 打开规范化导出弹窗：填写元数据（总体包可选勾选包含模块），一键下载 .json 或复制文本。
 *
 * @param {{
 *   ctx?: object | null,
 *   kind?: 'bundle'|'memory'|'orchestrator'|'search'|'image',
 *   defaultName?: string,
 *   toast?: (msg: string, opts?: object) => void,
 *   onExported?: (pack: object) => void,
 * }} [options]
 */
export function openExportPresetModal({
    ctx = null,
    kind = 'bundle',
    defaultName = '',
    toast = null,
    onExported = null,
} = {}) {
    ensurePresetPackStyles();
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || { extensionSettings: {} };
    const ext = liveCtx.extensionSettings || {};
    const isBundle = kind === 'bundle';

    // 总体整包默认勾选当前开启的模块（若都没开则默认全选，方便直接打包）
    const selectedModules = new Set();
    if (isBundle) {
        if (ext.memory_graph?.enabled) selectedModules.add('memory');
        if (ext.orchestrator?.enabled) selectedModules.add('orchestrator');
        if (ext.search_tools?.enabled || ext.search_tools?.preRequestEnabled) selectedModules.add('search');
        if (ext.sd?.illustration?.enabled || ext.sd?.interactive_mode || ext.sd?.function_tool) selectedModules.add('image');
        if (selectedModules.size === 0) {
            for (const m of BUNDLE_MODULE_KINDS) selectedModules.add(m);
        }
    }

    const dlg = h('dialog', {
        class: 'lw-pp-dialog',
        dataset: { ppModal: 'export', ppKind: kind },
        'aria-label': i18n('Export preset pack'),
    });

    const closeRef = { fn: () => dlg.remove() };
    const nameInput = h('input', {
        type: 'text',
        class: 'lw-pp-input',
        maxlength: 40,
        value: defaultName || (isBundle ? i18n('My Luker setup') : i18nFormat('My ${0} preset', kindLabel(kind))),
        placeholder: i18n('Give this preset a clear name'),
        'aria-label': i18n('Preset name'),
    });
    const authorInput = h('input', {
        type: 'text',
        class: 'lw-pp-input',
        maxlength: 24,
        value: '',
        placeholder: i18n('Optional author name'),
        'aria-label': i18n('Author (optional)'),
    });
    const descInput = h('input', {
        type: 'text',
        class: 'lw-pp-input',
        maxlength: 160,
        value: '',
        placeholder: i18n('One sentence on what kind of stories this fits'),
        'aria-label': i18n('Description (optional)'),
    });
    const tagsInput = h('input', {
        type: 'text',
        class: 'lw-pp-input',
        maxlength: 80,
        value: '',
        placeholder: i18n('e.g. long story, mystery (comma separated)'),
        'aria-label': i18n('Tags (optional)'),
    });
    const errBox = h('div', { class: 'lw-pp-error-box', role: 'alert', hidden: true });
    const modBox = h('div', { class: 'lw-pp-mod-picks' });
    const fpNote = h('div', { class: 'lw-pp-shield', dataset: { ppExportFeaturePresets: 'true' } });

    const paintFeaturePresetHint = () => {
        clear(fpNote);
        const names = listReferencedFeaturePresetsForExport(liveCtx, {
            kind,
            includeModules: isBundle ? [...selectedModules] : null,
        });
        const text = names.length > 0
            ? i18nFormat('Auto-includes ${0} custom feature preset(s): ${1} (sanitized, main chat preset is never included).', names.length, names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : ''))
            : i18n('Your features currently use official built-in presets, so no extra OpenAI preset files need to be bundled.');
        put(fpNote, ppIcon('package', 15), h('span', { text }));
    };

    const paintModules = () => {
        if (isBundle) {
            clear(modBox);
            for (const m of BUNDLE_MODULE_KINDS) {
                const checked = selectedModules.has(m);
                modBox.appendChild(h('button', {
                    type: 'button',
                    class: `lw-pp-mod-chip ${checked ? 'is-checked' : ''}`.trim(),
                    dataset: { ppExportMod: m },
                    'aria-pressed': String(checked),
                    onClick: () => {
                        if (selectedModules.has(m)) selectedModules.delete(m);
                        else selectedModules.add(m);
                        paintModules();
                    },
                },
                h('span', { text: checked ? '✓' : '+' }),
                h('span', { text: kindLabel(m) })));
            }
        }
        paintFeaturePresetHint();
    };
    paintModules();

    let exporting = false;
    const buildPackOrShowError = async () => {
        errBox.hidden = true;
        errBox.textContent = '';
        const name = nameInput.value.trim();
        if (!name) {
            errBox.textContent = i18n('Please enter a preset name first.');
            errBox.hidden = false;
            nameInput.focus();
            return null;
        }
        if (isBundle && selectedModules.size === 0) {
            errBox.textContent = i18n('Please select at least one module to export.');
            errBox.hidden = false;
            return null;
        }
        const tags = tagsInput.value
            .split(/[,，、\s]+/)
            .map(t => t.trim())
            .filter(Boolean);
        try {
            return await buildPresetPackFromContextAsync(liveCtx, {
                kind,
                meta: {
                    name,
                    author: authorInput.value.trim(),
                    description: descInput.value.trim(),
                    tags,
                },
                includeModules: isBundle ? [...selectedModules] : null,
            });
        } catch (err) {
            errBox.textContent = String(err?.message || err);
            errBox.hidden = false;
            return null;
        }
    };

    const head = h('header', { class: 'lw-pp-dlg-head' },
        h('div', { class: 'lw-pp-dlg-title-group' },
            h('div', { class: 'lw-pp-dlg-icon' }, ppIcon('download', 17)),
            h('div', {},
                h('h3', { class: 'lw-pp-dlg-title', text: isBundle ? i18n('Export full preset bundle') : i18nFormat('Export ${0} preset', kindLabel(kind)) }),
                h('div', { class: 'lw-pp-dlg-sub', text: i18nFormat('Standard schema v${0} · Ready to share', PRESET_PACK_SCHEMA_VERSION) }))),
        h('button', {
            type: 'button',
            class: 'lw-pp-btn is-ghost is-icon',
            'aria-label': i18n('Close'),
            onClick: () => closeRef.fn(),
        }, ppIcon('x', 15)));

    const body = h('div', { class: 'lw-pp-dlg-body' },
        h('div', { class: 'lw-pp-form-grid' },
            h('label', { class: 'lw-pp-field' },
                h('span', { class: 'lw-pp-label', text: i18n('Preset name') }),
                nameInput),
            h('label', { class: 'lw-pp-field' },
                h('span', { class: 'lw-pp-label', text: i18n('Author (optional)') }),
                authorInput),
            h('label', { class: 'lw-pp-field is-full' },
                h('span', { class: 'lw-pp-label', text: i18n('Description (optional)') }),
                descInput),
            h('label', { class: 'lw-pp-field is-full' },
                h('span', { class: 'lw-pp-label', text: i18n('Tags (optional)') }),
                tagsInput)),
        isBundle
            ? h('div', { class: 'lw-pp-field' },
                h('span', { class: 'lw-pp-label', text: i18n('Modules included in this bundle') }),
                modBox)
            : null,
        fpNote,
        h('div', { class: 'lw-pp-shield' },
            ppIcon('shield', 15),
            h('span', { text: i18n('Auto-sanitized: never includes API keys, base URLs, connection names, or chat history.') })),
        errBox);

    const foot = h('footer', { class: 'lw-pp-dlg-foot' },
        h('button', {
            type: 'button',
            class: 'lw-pp-btn is-ghost',
            onClick: () => closeRef.fn(),
        }, i18n('Cancel')),
        h('button', {
            type: 'button',
            class: 'lw-pp-btn',
            dataset: { ppAction: 'copy-json' },
            onClick: async () => {
                if (exporting) return;
                exporting = true;
                try {
                    const pack = await buildPackOrShowError();
                    if (!pack) return;
                    const text = serializePresetPack(pack);
                    const ok = await copyText(text).catch(() => false);
                    if (ok) {
                        toast?.(i18n('Preset JSON copied to clipboard'));
                        onExported?.(pack);
                        closeRef.fn();
                    } else {
                        errBox.textContent = i18n('Clipboard unavailable — please use Download JSON instead.');
                        errBox.hidden = false;
                    }
                } finally {
                    exporting = false;
                }
            },
        }, ppIcon('copy', 13), h('span', { text: i18n('Copy JSON') })),
        h('button', {
            type: 'button',
            class: 'lw-pp-btn is-primary',
            dataset: { ppAction: 'download-json' },
            onClick: async () => {
                if (exporting) return;
                exporting = true;
                try {
                    const pack = await buildPackOrShowError();
                    if (!pack) return;
                    triggerJsonDownload(buildPresetPackFilename(pack), serializePresetPack(pack));
                    toast?.(i18nFormat('Exported preset "${0}"', pack.meta.name));
                    onExported?.(pack);
                    closeRef.fn();
                } finally {
                    exporting = false;
                }
            },
        }, ppIcon('download', 13), h('span', { text: i18n('Download .json') })));

    put(dlg, head, body, foot);
    closeRef.fn = mountModalDialog(dlg);
    return closeRef.fn;
}

// ---------------------------------------------------------------------------
// 2. 导入预设包弹窗（拖拽 / 点选 / 粘贴 + 强校验预览 + 保存或立即应用）
// ---------------------------------------------------------------------------

/**
 * 打开规范化导入弹窗，带拖拽区、实时强校验、安全预览与跨入口智能提取。
 *
 * @param {{
 *   ctx?: object | null,
 *   expectedKind?: 'bundle'|'memory'|'orchestrator'|'search'|'image' | null,
 *   registry?: object | null,
 *   toast?: (msg: string, opts?: object) => void,
 *   onSaved?: (pack: object) => void,
 *   onApplied?: (pack: object) => void,
 * }} [options]
 */
export function openImportPresetModal({
    ctx = null,
    expectedKind = 'bundle',
    registry = null,
    toast = null,
    onSaved = null,
    onBeforeApply = null,
    onApplied = null,
} = {}) {
    ensurePresetPackStyles();
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || { extensionSettings: {} };
    const dlg = h('dialog', {
        class: 'lw-pp-dialog',
        dataset: { ppModal: 'import', ppExpectedKind: expectedKind || 'any' },
        'aria-label': i18n('Import preset pack'),
    });

    const closeRef = { fn: () => dlg.remove() };
    let parsedResult = null;
    let busy = false;

    const previewHost = h('div', { class: 'lw-pp-preview-host' });
    const fileInput = h('input', {
        type: 'file',
        accept: '.json,application/json',
        hidden: true,
    });
    const pasteArea = h('textarea', {
        class: 'lw-pp-textarea',
        placeholder: i18n('Paste a Luker preset JSON string here…'),
        'aria-label': i18n('Paste preset JSON'),
    });

    const saveOnlyBtn = h('button', {
        type: 'button',
        class: 'lw-pp-btn',
        dataset: { ppAction: 'save-only' },
        disabled: true,
        onClick: () => {
            if (busy || !parsedResult?.ok) return;
            try {
                const saved = saveCustomPresetPack(liveCtx, parsedResult.pack);
                toast?.(i18nFormat('Saved preset "${0}" to list', saved.meta.name));
                onSaved?.(saved);
                closeRef.fn();
            } catch (err) {
                toast?.(String(err?.message || err), { error: true });
            }
        },
    }, i18n('Save to list only'));

    const applyNowBtn = h('button', {
        type: 'button',
        class: 'lw-pp-btn is-primary',
        dataset: { ppAction: 'import-and-apply' },
        disabled: true,
        onClick: async () => {
            if (busy || !parsedResult?.ok) return;
            busy = true;
            saveOnlyBtn.disabled = true;
            applyNowBtn.disabled = true;
            try {
                const saved = saveCustomPresetPack(liveCtx, parsedResult.pack);
                await onBeforeApply?.(saved);
                await applyPresetPackToContext(liveCtx, saved, { registry });
                toast?.(i18nFormat('Imported and applied "${0}"', saved.meta.name));
                onSaved?.(saved);
                onApplied?.(saved);
                closeRef.fn();
            } catch (err) {
                busy = false;
                saveOnlyBtn.disabled = false;
                applyNowBtn.disabled = false;
                toast?.(String(err?.message || err), { error: true });
            }
        },
    }, i18n('Import & apply now'));

    function paintValidation() {
        clear(previewHost);
        saveOnlyBtn.disabled = !parsedResult?.ok;
        applyNowBtn.disabled = !parsedResult?.ok;
        if (!parsedResult) return;

        if (!parsedResult.ok) {
            put(previewHost, h('div', { class: 'lw-pp-error-box', role: 'alert' },
                h('strong', { text: i18n('Preset validation failed') }),
                ...parsedResult.errors.map(e => h('div', { text: `• ${e.message}` }))));
            return;
        }

        const { pack, summary, warnings, extractedFromBundle, routedFromSingleKind } = parsedResult;
        const tone = KIND_TONES[pack.kind] || KIND_TONES.bundle;
        put(previewHost,
            h('div', { class: 'lw-pp-shield' },
                ppIcon('shield', 15),
                h('span', { text: i18nFormat('Schema v${0} verified · Safe & contains no API keys', pack.schemaVersion) })),
            extractedFromBundle
                ? h('div', { class: 'lw-pp-info-note', text: i18nFormat('Extracted the ${0} section automatically from a full preset bundle.', kindLabel(pack.kind)) })
                : null,
            routedFromSingleKind
                ? h('div', { class: 'lw-pp-info-note', text: i18nFormat('Detected standalone ${0} preset — will be saved under ${0}.', kindLabel(pack.kind)) })
                : null,
            ...(warnings || []).map(w => h('div', { class: 'lw-pp-warn-note', text: w })),
            h('div', { class: 'lw-pp-preview-card', style: { '--pp-tone': tone } },
                h('div', { class: 'lw-pp-card-head' },
                    h('div', { class: 'lw-pp-card-title-box' },
                        h('span', { class: 'lw-pp-card-title', text: pack.meta.name }),
                        pack.meta.author
                            ? h('span', { class: 'lw-pp-card-author', text: i18nFormat('by ${0}', pack.meta.author) })
                            : null),
                    h('span', { class: 'lw-pp-pill is-kind', text: kindLabel(pack.kind) })),
                pack.meta.description
                    ? h('p', { class: 'lw-pp-card-desc', text: pack.meta.description })
                    : null,
                pack.meta.tags?.length
                    ? h('div', { class: 'lw-pp-card-tags' }, pack.meta.tags.map(t => h('span', { class: 'lw-pp-tag', text: t })))
                    : null,
                h('ul', { class: 'lw-pp-preview-list' },
                    summary.items.map(item => h('li', { class: 'lw-pp-preview-item' },
                        h('span', { class: 'lw-pp-dot', style: { '--pp-tone': KIND_TONES[item.kind] || tone } }),
                        h('span', { text: `${kindLabel(item.kind)}：${item.text}` }))))));
    }

    function parseRawText(text) {
        parsedResult = validatePresetPack(text, { expectedKind });
        paintValidation();
    }

    async function handleFile(file) {
        if (!file) return;
        try {
            const text = await file.text();
            parseRawText(text);
        } catch (err) {
            parsedResult = { ok: false, errors: [{ code: 'read_error', path: '$', message: String(err?.message || err) }] };
            paintValidation();
        }
    }

    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (file) void handleFile(file);
        fileInput.value = '';
    });

    const dropzone = h('div', {
        class: 'lw-pp-dropzone',
        role: 'button',
        tabIndex: 0,
        onClick: () => fileInput.click(),
        onKeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInput.click();
            }
        },
        onDragover: (e) => {
            e.preventDefault();
            dropzone.classList.add('is-dragover');
        },
        onDragleave: () => dropzone.classList.remove('is-dragover'),
        onDrop: (e) => {
            e.preventDefault();
            dropzone.classList.remove('is-dragover');
            const file = e.dataTransfer?.files?.[0];
            if (file) void handleFile(file);
        },
    },
    h('div', { class: 'lw-pp-drop-icon' }, ppIcon('upload', 19)),
    h('div', { class: 'lw-pp-drop-title', text: i18n('Drop a .json preset file here, or click to browse') }),
    h('div', {
        class: 'lw-pp-drop-sub',
        text: expectedKind && expectedKind !== 'bundle'
            ? i18nFormat('Accepts ${0} presets or full bundles (auto-extracts ${0})', kindLabel(expectedKind))
            : i18n('Accepts full bundles and individual module presets (.json)'),
    }));

    const pasteDetails = h('details', { class: 'lw-pp-paste-details' },
        h('summary', { text: i18n('Or paste preset JSON text directly') }),
        h('div', { class: 'lw-pp-paste-body' },
            pasteArea,
            h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
                h('button', {
                    type: 'button',
                    class: 'lw-pp-btn is-sm',
                    dataset: { ppAction: 'parse-paste' },
                    onClick: () => parseRawText(pasteArea.value),
                }, i18n('Validate & preview')))));

    const head = h('header', { class: 'lw-pp-dlg-head' },
        h('div', { class: 'lw-pp-dlg-title-group' },
            h('div', { class: 'lw-pp-dlg-icon' }, ppIcon('upload', 17)),
            h('div', {},
                h('h3', {
                    class: 'lw-pp-dlg-title',
                    text: expectedKind && expectedKind !== 'bundle'
                        ? i18nFormat('Import ${0} preset', kindLabel(expectedKind))
                        : i18n('Import preset pack'),
                }),
                h('div', { class: 'lw-pp-dlg-sub', text: i18n('Strictly validated · Existing API keys stay untouched') }))),
        h('button', {
            type: 'button',
            class: 'lw-pp-btn is-ghost is-icon',
            'aria-label': i18n('Close'),
            onClick: () => closeRef.fn(),
        }, ppIcon('x', 15)));

    const body = h('div', { class: 'lw-pp-dlg-body' }, fileInput, dropzone, pasteDetails, previewHost);
    const foot = h('footer', { class: 'lw-pp-dlg-foot' },
        h('button', {
            type: 'button',
            class: 'lw-pp-btn is-ghost',
            onClick: () => closeRef.fn(),
        }, i18n('Cancel')),
        saveOnlyBtn,
        applyNowBtn);

    put(dlg, head, body, foot);
    closeRef.fn = mountModalDialog(dlg);
    return closeRef.fn;
}

// ---------------------------------------------------------------------------
// 3. 统一「社区与自定义预设」卡片区块渲染器（总包 & 单模块通用）
// ---------------------------------------------------------------------------

/**
 * 渲染社区与自定义预设区块，自带「导入预设 / 导出当前」按钮与精美预设卡片网格。
 *
 * @param {{
 *   ctx?: object | null,
 *   kind: 'bundle'|'memory'|'orchestrator'|'search'|'image',
 *   showAllInBundle?: boolean,
 *   registry?: object | null,
 *   title?: string,
 *   toast?: (msg: string, opts?: object) => void,
 *   onApplied?: (pack: object) => void | Promise<void>,
 *   onChanged?: () => void,
 * }} options
 */
export function renderCustomPackSection({
    ctx = null,
    kind = 'bundle',
    showAllInBundle = true,
    registry = null,
    title = '',
    hideEmptyHint = false,
    toast = null,
    onBeforeApply = null,
    onApplied = null,
    onChanged = null,
} = {}) {
    ensurePresetPackStyles();
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || { extensionSettings: {} };
    const isBundleHost = kind === 'bundle';
    const packs = isBundleHost && showAllInBundle
        ? listCustomPresetPacks(liveCtx, null)
        : listCustomPresetPacks(liveCtx, kind);

    // 总体首页把 bundle 排在前，单模块包排在后
    const ordered = [...packs].sort((a, b) => {
        if (isBundleHost && a.kind !== b.kind) {
            if (a.kind === 'bundle') return -1;
            if (b.kind === 'bundle') return 1;
        }
        return 0;
    });

    const handleImport = () => openImportPresetModal({
        ctx: liveCtx,
        expectedKind: kind,
        registry,
        toast,
        onSaved: () => onChanged?.(),
        onBeforeApply,
        onApplied: async (pack) => {
            await onApplied?.(pack);
            onChanged?.();
        },
    });

    const handleExport = () => openExportPresetModal({
        ctx: liveCtx,
        kind,
        toast,
    });

    const secTitle = title || (isBundleHost
        ? i18n('Community & custom presets')
        : i18nFormat('Custom ${0} presets', kindLabel(kind)));

    const head = h('div', { class: 'lw-pp-sec-head' },
        h('div', { class: 'lw-pp-sec-title-wrap' },
            h('h3', { class: 'lw-pp-sec-title', text: secTitle }),
            ordered.length ? h('span', { class: 'lw-pp-count-pill', text: String(ordered.length) }) : null),
        h('div', { class: 'lw-pp-head-actions' },
            h('button', {
                type: 'button',
                class: 'lw-pp-btn is-sm is-primary',
                dataset: { ppTrigger: 'import', ppKind: kind },
                onClick: handleImport,
            }, ppIcon('upload', 13), h('span', { text: i18n('Import preset file') })),
            h('button', {
                type: 'button',
                class: 'lw-pp-btn is-sm',
                dataset: { ppTrigger: 'export', ppKind: kind },
                onClick: handleExport,
            }, ppIcon('download', 13), h('span', { text: isBundleHost ? i18n('Export bundle') : i18n('Export current') }))));

    let bodyNode = null;
    if (!ordered.length) {
        bodyNode = hideEmptyHint
            ? null
            : h('div', { class: 'lw-pp-empty' },
                h('div', { class: 'lw-pp-empty-info' },
                    h('span', { class: 'lw-pp-empty-badge' }, ppIcon('package', 16)),
                    h('span', {
                        class: 'lw-pp-empty-text',
                        text: isBundleHost
                            ? i18n('Import shared .json preset bundles or single-module presets from the community, or export your current setup to share.')
                            : i18nFormat('Import a shared ${0} preset (.json) or export your current setup for others.', kindLabel(kind)),
                    })));
    } else {
        const cards = ordered.map((pack) => {
            const activeId = getActiveCustomPackId(liveCtx, pack.kind);
            const isActive = Boolean(activeId && activeId === pack.meta.id);
            const tone = KIND_TONES[pack.kind] || KIND_TONES.bundle;
            const summary = summarizePresetPack(pack);
            const fallbackDesc = summary.items.map(it => it.text).join(' · ');
            let confirmingDelete = false;
            let confirmTimer = 0;

            const delBtn = h('button', {
                type: 'button',
                class: 'lw-pp-btn is-sm is-ghost is-icon',
                title: i18n('Remove preset pack'),
                'aria-label': i18n('Remove preset pack'),
                dataset: { ppDelete: pack.meta.id },
                onClick: () => {
                    if (!confirmingDelete) {
                        confirmingDelete = true;
                        delBtn.classList.remove('is-ghost', 'is-icon');
                        delBtn.classList.add('is-danger');
                        delBtn.textContent = i18n('Confirm delete');
                        if (confirmTimer) clearTimeout(confirmTimer);
                        confirmTimer = setTimeout(() => {
                            confirmTimer = 0;
                            if (!confirmingDelete || !delBtn.isConnected) return;
                            confirmingDelete = false;
                            delBtn.classList.remove('is-danger');
                            delBtn.classList.add('is-ghost', 'is-icon');
                            clear(delBtn);
                            delBtn.appendChild(ppIcon('trash', 13));
                        }, 3200);
                        return;
                    }
                    if (confirmTimer) {
                        clearTimeout(confirmTimer);
                        confirmTimer = 0;
                    }
                    confirmingDelete = false;
                    deleteCustomPresetPack(liveCtx, pack.meta.id);
                    toast?.(i18nFormat('Deleted preset "${0}"', pack.meta.name));
                    onChanged?.();
                },
            }, ppIcon('trash', 13));

            return h('article', {
                class: `lw-pp-card ${isActive ? 'is-active' : ''}`.trim(),
                style: { '--pp-tone': tone },
                dataset: { ppCardId: pack.meta.id, ppCardKind: pack.kind },
            },
            h('div', { class: 'lw-pp-card-head' },
                h('div', { class: 'lw-pp-card-title-box' },
                    h('span', { class: 'lw-pp-card-title', text: pack.meta.name }),
                    pack.meta.author
                        ? h('span', { class: 'lw-pp-card-author', text: i18nFormat('by ${0}', pack.meta.author) })
                        : null),
                h('div', { class: 'lw-pp-card-badges' },
                    isActive ? h('span', { class: 'lw-pp-pill is-ok', text: i18n('Active now') }) : null,
                    h('span', { class: 'lw-pp-pill is-kind', text: kindLabel(pack.kind) }))),
            h('p', { class: 'lw-pp-card-desc', text: pack.meta.description || fallbackDesc }),
            pack.meta.tags?.length
                ? h('div', { class: 'lw-pp-card-tags' }, pack.meta.tags.map(t => h('span', { class: 'lw-pp-tag', text: t })))
                : null,
            h('div', { class: 'lw-pp-card-foot' },
                h('button', {
                    type: 'button',
                    class: `lw-pp-btn is-sm ${isActive ? '' : 'is-primary'}`.trim(),
                    dataset: { ppApply: pack.meta.id },
                    onClick: async () => {
                        try {
                            await onBeforeApply?.(pack);
                            await applyPresetPackToContext(liveCtx, pack, { registry });
                            toast?.(i18nFormat('Applied preset "${0}"', pack.meta.name));
                            await onApplied?.(pack);
                            onChanged?.();
                        } catch (err) {
                            toast?.(String(err?.message || err), { error: true });
                        }
                    },
                }, isActive ? i18n('Re-apply') : i18n('Apply preset')),
                h('div', { class: 'lw-pp-card-tools' },
                    h('button', {
                        type: 'button',
                        class: 'lw-pp-btn is-sm is-ghost is-icon',
                        title: i18n('Export .json to share'),
                        'aria-label': i18n('Export .json to share'),
                        dataset: { ppShare: pack.meta.id },
                        onClick: () => {
                            triggerJsonDownload(buildPresetPackFilename(pack), serializePresetPack(pack));
                            toast?.(i18nFormat('Exported preset "${0}"', pack.meta.name));
                        },
                    }, ppIcon('download', 13)),
                    delBtn)));
        });
        bodyNode = h('div', { class: 'lw-pp-grid' }, cards);
    }

    return h('section', {
        class: 'lw-pp-sec',
        dataset: { customPacksSection: kind },
    }, head, bodyNode);
}
