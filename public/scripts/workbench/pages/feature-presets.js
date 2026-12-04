// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 「API 设置与功能预设」页里的「功能预设」区块（奶人版 & 高级版共用）：
//   - 把 Luker 内置预设（清单来自 lib/builtin-presets.js 的 listBuiltinPresetMetas）导入到用户的预设库；
//   - 每行：名称 + 「已导入」状态 + 查看 / 导入；
//   - 顶部导入来源按钮由 PRESET_IMPORT_SOURCES 注册表驱动：没有 run 的来源显示为禁用的「即将支持」，
//     以后接上「从链接导入」「上传预设文件」只需给对应条目补 run，不用改页面结构。

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../lens-shared/util.js';
import { button, helpButton, pillTag } from '../ui/components.js';
import { listBuiltinPresetMetas } from '../../lib/builtin-presets.js';
import { copyBuiltinPresetToLibrary, openBuiltinPresetViewer } from '../../lens-shared/preset-examples.js';
import { suggestCopyName } from '../../lens-shared/builtin-preset-viewer.js';

/**
 * 额外导入来源注册表。`run(ctx)` 存在即视为可用；`ctx` = { app, refresh }。
 * @type {ReadonlyArray<{ id: string, label: () => string, iconName: string, run?: (ctx: { app: object, refresh: () => void }) => Promise<unknown> | unknown }>}
 */
export const PRESET_IMPORT_SOURCES = Object.freeze([
    Object.freeze({ id: 'url', label: () => i18n('Import from link'), iconName: 'globe' }),
    Object.freeze({ id: 'file', label: () => i18n('Upload preset file'), iconName: 'upload' }),
]);

function defaultListLibraryNames() {
    const ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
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

/**
 * @param {object} app
 * @param {{
 *   listMetas?: () => ReadonlyArray<{ id: string, ref: string, defaultCopyName: string, defaultDeriveMode: string, titleKey: string, descriptionKey: string }>,
 *   listLibraryNames?: () => string[],
 *   openViewer?: typeof openBuiltinPresetViewer,
 *   copyToLibrary?: typeof copyBuiltinPresetToLibrary,
 *   sources?: typeof PRESET_IMPORT_SOURCES,
 *   onImported?: (name: string) => void,
 * }} [deps]
 */
export function createFeaturePresetsSection(app, {
    listMetas = listBuiltinPresetMetas,
    listLibraryNames = defaultListLibraryNames,
    openViewer = openBuiltinPresetViewer,
    copyToLibrary = copyBuiltinPresetToLibrary,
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
                app.toast?.(i18nFormat('Imported to preset library as "${0}"', res.name));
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
                    const res = await src.run({ app, refresh: () => { if (el.isConnected) paint(); } });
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
                ghost: true,
                disabled: !ready,
                title: ready ? label : i18n('Coming soon'),
            });
            // 禁用按钮在部分浏览器不触发悬停提示，外层再挂一次 title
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
                    i18n('Built-in presets are ready-made prompt setups shipped with Luker. Import one to get an editable copy in your preset library. Your current main preset does not change.'),
                    ...metas.map(m => ({ label: presetTitle(m), text: m.descriptionKey ? i18n(m.descriptionKey) : '' })),
                    i18n('If a preset with the same name already exists, you will be asked before it is overwritten. Importing again creates a renamed copy.'),
                ])),
            h('div', { class: 'wb-fp-sources' }, buildSourceButtons()));

        const rows = metas.map((meta) => {
            const imported = isBuiltinPresetImported(meta, names);
            const isBusy = busyId === meta.id;
            const isViewing = viewingRef === meta.ref;
            return h('div', {
                class: `wb-fp-row ${imported ? 'is-imported' : ''}`.trim(),
                dataset: { builtinPreset: meta.id, imported: String(imported) },
            },
            h('div', { class: 'wb-fp-row-main' },
                h('div', { class: 'wb-fp-row-head' },
                    h('span', { class: 'wb-fp-row-name', text: presetTitle(meta) }),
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
