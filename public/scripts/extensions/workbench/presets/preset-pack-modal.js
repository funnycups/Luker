// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Unified Workbench Preset Pack modal (Library / Import / Export).
// Accessible from Workbench Quick Setup, Overview, Settings, and any
// registered extension's "Preset pack" SettingsLink via
// `workbench.openPresetPackModal({ kind, mode })`.

import { h, put, clear, relativeTime } from '../../../lens-shared/util.js';
import { createLukerSelect } from '../../../lens-shared/select.js';
import {
    attachBackdropClickDismiss,
    cleanupPopupChildOverlays,
    hasOpenPopupChildOverlay,
} from '../../../lib/popup-dialog.js';
import { i18n, i18nFormat } from '../i18n.js';
import { icon } from '../icons.js';
import { button, pillTag } from '../ui/components.js';
import { defaultRegistry } from '../registry.js';
import {
    applyPresetPack,
    buildPresetPackFilename,
    buildPresetPackFromContext,
    deleteCustomPresetPack,
    listModulePackFeatures,
    listPresetPackKinds,
    loadCustomPresetPackState,
    presetPackKindLabel,
    saveCustomPresetPack,
    serializePresetPack,
    summarizePresetPack,
    validatePresetPack,
} from './preset-pack.js';

function triggerJsonDownload(filename, jsonText) {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return false;
    }
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}

/**
 * Open the unified Preset Pack modal.
 *
 * @param {{
 *   host?: HTMLElement | null,
 *   ctx?: object | null,
 *   registry?: object | null,
 *   backups?: object | null,
 *   history?: object | null,
 *   runExclusiveWrite?: (fn: () => Promise<any>) => Promise<{ busy: boolean, value: any }>,
 *   toast?: (msg: string, opts?: object) => void,
 *   reload?: () => void,
 *   kind?: string,
 *   mode?: 'library' | 'import' | 'export',
 * }} [options]
 */
export async function openPresetPackModal(options = {}) {
    const {
        host = typeof document !== 'undefined' ? document.body : null,
        ctx = globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null,
        registry = defaultRegistry,
        backups = null,
        history = null,
        runExclusiveWrite = async (fn) => ({ busy: false, value: await fn() }),
        toast = (msg, opts) => {
            if (opts?.error) globalThis.toastr?.error?.(msg);
            else if (opts?.warn) globalThis.toastr?.warning?.(msg);
            else globalThis.toastr?.success?.(msg);
        },
        reload = () => {},
        onMount = null,
        onClose = null,
        kind: initialKind = 'bundle',
        mode: initialMode = 'library',
    } = options;

    if (!host) return { el: null, close() {} };

    const availableKinds = listPresetPackKinds(registry);
    const normalizedInitialKind = availableKinds.includes(initialKind) ? initialKind : 'bundle';
    let activeTab = ['library', 'import', 'export'].includes(initialMode) ? initialMode : 'library';
    let filterKind = normalizedInitialKind === 'bundle' ? 'all' : normalizedInitialKind;
    let exportKind = normalizedInitialKind;
    const moduleFeatures = listModulePackFeatures(registry);
    const selectedExportModules = new Set(moduleFeatures.map(f => f.kind));

    // Library state
    let libraryPacks = [];
    let libraryLoading = true;
    let libraryError = '';
    let activePackByKind = {};
    let armedDeleteId = '';
    let busyAction = '';
    let libraryRefreshSeq = 0;

    // Import state
    let importRawText = '';
    let importResult = null;
    const importExpectedKind = normalizedInitialKind === 'bundle' ? null : normalizedInitialKind;

    // Export state
    let exportName = '';
    let exportAuthor = '';
    let exportDescription = '';
    let exportTagsText = '';
    let exportIncludePresets = true;
    let exportNotice = '';
    let exportWarnings = [];

    let closed = false;
    let exportKindSelect = null;
    const prevFocus = typeof document !== 'undefined' ? document.activeElement : null;

    // If mounted directly on document.body (outside .wbench), wrap with .wbench + synced data-theme so light/dark tokens apply.
    const needsScopeWrap = !host.closest?.('.wbench');
    const resolvedTheme = needsScopeWrap
        ? (
            host.ownerDocument?.querySelector?.('.wbench[data-theme]')?.dataset?.theme
            || (globalThis.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark')
        )
        : '';
    const backdrop = h('div', {
        class: `wb-pp-backdrop${needsScopeWrap ? ' wbench' : ''}`,
        dataset: {
            wbPresetPackModal: 'true',
            ...(resolvedTheme ? { theme: resolvedTheme } : {}),
        },
    });
    const dialog = h('div', {
        class: 'wb-pp-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': i18n('Preset Packs'),
    });
    backdrop.appendChild(dialog);

    const detachBackdrop = attachBackdropClickDismiss(backdrop, { onBackdropClick: close });
    backdrop.__lwDismiss = close;

    function close() {
        if (closed) return;
        closed = true;
        detachBackdrop();
        cleanupPopupChildOverlays(dialog);
        exportKindSelect?.destroy?.();
        exportKindSelect = null;
        if (typeof document !== 'undefined') {
            document.removeEventListener('keydown', onKeydown);
        }
        delete backdrop.__lwDismiss;
        backdrop.remove();
        onClose?.();
        if (prevFocus && typeof prevFocus.focus === 'function') {
            try { prevFocus.focus(); } catch { /* ignore */ }
        }
    }

    function onKeydown(ev) {
        if (ev.key !== 'Escape' || ev.isComposing || ev.keyCode === 229) return;
        if (hasOpenPopupChildOverlay(dialog, document)) return;
        ev.preventDefault();
        ev.stopPropagation();
        close();
    }

    if (typeof document !== 'undefined') {
        document.addEventListener('keydown', onKeydown);
    }

    async function refreshLibrary() {
        const seq = ++libraryRefreshSeq;
        libraryLoading = true;
        libraryError = '';
        if (activeTab === 'library') paint();
        try {
            const state = await loadCustomPresetPackState(ctx);
            if (seq !== libraryRefreshSeq || closed) return;
            libraryPacks = state.packs;
            activePackByKind = state.activePackIds;
        } catch (err) {
            if (seq !== libraryRefreshSeq || closed) return;
            libraryError = String(err?.message || err);
        } finally {
            if (seq === libraryRefreshSeq && !closed) {
                libraryLoading = false;
                if (activeTab === 'library') paint();
            }
        }
    }

    function evaluateImportText(text) {
        importRawText = text;
        if (!String(text || '').trim()) {
            importResult = null;
            return;
        }
        importResult = validatePresetPack(text, {
            expectedKind: importExpectedKind,
            registry,
        });
    }

    async function handleImportFile(file) {
        if (!file) return;
        try {
            const text = await file.text();
            evaluateImportText(text);
            paint();
        } catch (err) {
            toast(i18nFormat('Failed to read file: ${0}', err?.message || err), { error: true });
        }
    }

    async function handleSaveImportedPack() {
        if (!importResult?.ok || !importResult.pack || busyAction) return;
        busyAction = 'import-save';
        paint();
        try {
            const saved = await saveCustomPresetPack(ctx, importResult.pack, { registry });
            toast(i18nFormat('Saved preset pack "${0}" to library', saved.meta.name));
            await refreshLibrary();
        } catch (err) {
            toast(String(err?.message || err), { error: true });
        } finally {
            busyAction = '';
            paint();
        }
    }

    async function handleApplyPack(pack, { markActive = false } = {}) {
        if (!pack || busyAction) return;
        busyAction = `apply:${pack.meta?.id || 'import'}`;
        paint();
        try {
            const run = await runExclusiveWrite(() => applyPresetPack(ctx, pack, {
                expectedKind: importExpectedKind,
                registry,
                backups,
                history,
                markActive,
            }));
            if (run?.busy) {
                toast(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            const res = run?.value;
            const warnSuffix = res?.warnings?.length ? ` (${res.warnings.length})` : '';
            toast(`${i18nFormat('Applied preset pack "${0}"', pack.meta?.name || '')}${warnSuffix}`);
            if (res?.warnings?.length) {
                for (const w of res.warnings) toast(w, { warn: true });
            }
            reload?.();
            await refreshLibrary();
        } catch (err) {
            toast(i18nFormat('Could not apply preset pack: ${0}', err?.message || err), { error: true });
        } finally {
            busyAction = '';
            paint();
        }
    }

    async function handleDeletePack(packId) {
        if (!packId || busyAction) return;
        if (armedDeleteId !== packId) {
            armedDeleteId = packId;
            paint();
            return;
        }
        armedDeleteId = '';
        busyAction = `delete:${packId}`;
        paint();
        try {
            await deleteCustomPresetPack(ctx, packId);
            toast(i18n('Preset pack deleted'));
            await refreshLibrary();
        } catch (err) {
            toast(String(err?.message || err), { error: true });
        } finally {
            busyAction = '';
            paint();
        }
    }

    async function buildCurrentExport() {
        const tags = exportTagsText
            .split(/[,，]/)
            .map(t => t.trim())
            .filter(Boolean);
        return buildPresetPackFromContext(ctx, {
            kind: exportKind,
            meta: {
                name: exportName.trim() || presetPackKindLabel(exportKind, registry),
                author: exportAuthor.trim(),
                description: exportDescription.trim(),
                tags,
            },
            includeModules: exportKind === 'bundle' ? [...selectedExportModules] : null,
            includeFeaturePresets: exportIncludePresets,
            registry,
        });
    }

    async function handleExportSave() {
        if (busyAction) return;
        busyAction = 'export-save';
        exportNotice = '';
        exportWarnings = [];
        paint();
        try {
            const built = await buildCurrentExport();
            const saved = await saveCustomPresetPack(ctx, built.pack, { registry });
            exportWarnings = [...built.warnings];
            const presetCount = Object.keys(built.pack.featurePresets || {}).length;
            exportNotice = i18nFormat(
                'Saved "${0}" (${1} bundled presets, ${2} local/secret fields stripped).',
                saved.meta.name,
                presetCount,
                built.stripped.length,
            );
            toast(i18nFormat('Saved preset pack "${0}" to library', saved.meta.name));
            await refreshLibrary();
        } catch (err) {
            toast(String(err?.message || err), { error: true });
        } finally {
            busyAction = '';
            paint();
        }
    }

    async function handleExportDownload() {
        if (busyAction) return;
        busyAction = 'export-download';
        exportNotice = '';
        exportWarnings = [];
        paint();
        try {
            const built = await buildCurrentExport();
            const filename = buildPresetPackFilename(built.pack);
            const jsonText = serializePresetPack(built.pack);
            triggerJsonDownload(filename, jsonText);
            exportWarnings = [...built.warnings];
            const presetCount = Object.keys(built.pack.featurePresets || {}).length;
            exportNotice = i18nFormat(
                'Exported "${0}" (${1} bundled presets, ${2} local/secret fields stripped).',
                filename,
                presetCount,
                built.stripped.length,
            );
            toast(i18nFormat('Exported preset pack "${0}"', built.pack.meta.name));
        } catch (err) {
            toast(String(err?.message || err), { error: true });
        } finally {
            busyAction = '';
            paint();
        }
    }

    function renderHeader() {
        const subtitle = normalizedInitialKind === 'bundle'
            ? i18n('Share sanitized setups or single-module packs without API keys or overwriting your main chat preset.')
            : i18nFormat('Scoped to ${0} — dropping a full bundle extracts only this module.', presetPackKindLabel(normalizedInitialKind, registry));

        return h('header', { class: 'wb-pp-head' },
            h('div', { class: 'wb-pp-head-text' },
                h('h3', { class: 'wb-pp-title', text: i18n('Preset Packs') }),
                h('p', { class: 'wb-pp-sub', text: subtitle })),
            h('button', {
                type: 'button',
                class: 'wb-pp-close',
                'aria-label': i18n('Close'),
                onClick: close,
            }, icon('x', { size: 16 })));
    }

    function renderTabs() {
        const tabs = [
            ['library', i18n('Library')],
            ['import', i18n('Import')],
            ['export', i18n('Export')],
        ];
        return h('nav', { class: 'wb-pp-tabs', role: 'tablist' },
            ...tabs.map(([id, label]) => h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': String(activeTab === id),
                class: `wb-pp-tab${activeTab === id ? ' is-active' : ''}`,
                dataset: { ppTab: id },
                onClick: () => {
                    activeTab = id;
                    armedDeleteId = '';
                    paint();
                },
                text: label,
            })));
    }

    function renderLibraryTab() {
        const filterChoices = [
            ['all', i18n('All')],
            ...availableKinds.map(k => [k, presetPackKindLabel(k, registry)]),
        ];
        const visiblePacks = filterKind === 'all'
            ? libraryPacks
            : libraryPacks.filter(p => p.kind === filterKind);

        return h('div', { class: 'wb-pp-pane', dataset: { ppPane: 'library' } },
            h('div', { class: 'wb-pp-filter-row' },
                ...filterChoices.map(([k, label]) => h('button', {
                    type: 'button',
                    class: `wb-pp-chip${filterKind === k ? ' is-active' : ''}`,
                    dataset: { ppFilter: k },
                    onClick: () => { filterKind = k; armedDeleteId = ''; paint(); },
                    text: label,
                }))),
            libraryError
                ? h('div', { class: 'wb-pp-alert is-error', dataset: { ppLibraryError: 'true' }, text: libraryError })
                : null,
            libraryLoading
                ? h('p', { class: 'wb-note', text: i18n('Loading preset packs…') })
                : (visiblePacks.length === 0
                    ? h('p', { class: 'wb-note wb-pp-empty', text: i18n('No saved preset packs yet. Import a JSON pack or export your current setup.') })
                    : h('div', { class: 'wb-pp-list' },
                        ...visiblePacks.map((pack) => {
                            const id = pack.meta?.id || '';
                            const isActive = activePackByKind[pack.kind] === id;
                            const isArmed = armedDeleteId === id;
                            const delBtn = button(
                                isArmed ? i18n('Confirm delete') : i18n('Delete'),
                                () => { void handleDeletePack(id); },
                                {
                                    small: true,
                                    ghost: !isArmed,
                                    danger: isArmed,
                                    disabled: Boolean(busyAction),
                                    className: isArmed ? 'is-danger' : '',
                                },
                            );
                            delBtn.dataset.ppPackDelete = id;

                            const applyBtn = button(
                                i18n('Apply'),
                                () => { void handleApplyPack(pack, { markActive: true }); },
                                { primary: true, small: true, disabled: Boolean(busyAction) },
                            );
                            applyBtn.dataset.ppPackApply = id;

                            const exportBtn = button(
                                i18n('Export'),
                                () => {
                                    triggerJsonDownload(buildPresetPackFilename(pack), serializePresetPack(pack));
                                    toast(i18nFormat('Exported preset pack "${0}"', pack.meta?.name || ''));
                                },
                                { ghost: true, small: true, disabled: Boolean(busyAction) },
                            );
                            exportBtn.dataset.ppPackExport = id;

                            return h('article', { class: 'wb-pp-card', dataset: { ppPackCard: id } },
                                h('div', { class: 'wb-pp-card-head' },
                                    h('div', { class: 'wb-pp-card-title-wrap' },
                                        h('strong', { class: 'wb-pp-card-name', text: pack.meta?.name || id }),
                                        pillTag(presetPackKindLabel(pack.kind, registry), ''),
                                        isActive ? pillTag(i18n('Last applied'), 'ok') : null),
                                    h('span', { class: 'wb-note', text: pack.meta?.createdAt ? relativeTime(Date.parse(pack.meta.createdAt)) : '' })),
                                pack.meta?.description
                                    ? h('p', { class: 'wb-pp-card-desc', text: pack.meta.description })
                                    : null,
                                h('div', { class: 'wb-note', text: [summarizePresetPack(pack, registry), pack.meta?.author ? i18nFormat('By ${0}', pack.meta.author) : ''].filter(Boolean).join(' · ') }),
                                pack.meta?.tags?.length
                                    ? h('div', { class: 'wb-pp-tags' }, ...pack.meta.tags.map(t => h('span', { class: 'wb-pp-tag', text: t })))
                                    : null,
                                h('div', { class: 'wb-pp-card-acts' }, applyBtn, exportBtn, delBtn));
                        }))));
    }

    function renderImportTab() {
        const fileInput = h('input', {
            type: 'file',
            accept: '.json,application/json',
            class: 'wb-pp-file-input',
            dataset: { ppImportFile: 'true' },
            onChange: (ev) => {
                const file = ev.target?.files?.[0];
                if (file) void handleImportFile(file);
            },
        });

        const dropzone = h('div', {
            class: 'wb-pp-dropzone',
            onDragover: (ev) => { ev.preventDefault(); dropzone.classList.add('is-dragover'); },
            onDragleave: () => { dropzone.classList.remove('is-dragover'); },
            onDrop: (ev) => {
                ev.preventDefault();
                dropzone.classList.remove('is-dragover');
                const file = ev.dataTransfer?.files?.[0];
                if (file) void handleImportFile(file);
            },
        },
        h('span', { class: 'wb-note', text: i18n('Drop a .json preset pack here, or choose a file') }),
        fileInput,
        button(i18n('Choose .json file'), () => fileInput.click(), { ghost: true, small: true, iconName: 'upload' }));

        const textarea = h('textarea', {
            class: 'wb-pp-textarea',
            rows: '6',
            placeholder: i18n('Or paste preset pack JSON here…'),
            dataset: { ppImportText: 'true' },
            onInput: (ev) => {
                evaluateImportText(ev.target.value);
                renderImportFeedback(feedbackHost);
            },
        });
        textarea.value = importRawText;

        const feedbackHost = h('div', { class: 'wb-pp-feedback' });
        renderImportFeedback(feedbackHost);

        return h('div', { class: 'wb-pp-pane', dataset: { ppPane: 'import' } },
            dropzone,
            textarea,
            feedbackHost);
    }

    function renderImportFeedback(container) {
        clear(container);
        if (!importResult) return;

        if (!importResult.ok) {
            put(container,
                h('div', { class: 'wb-pp-alert is-error', dataset: { ppImportErrors: 'true' } },
                    h('strong', { text: i18n('Validation failed') }),
                    h('ul', { class: 'wb-pp-msg-list' },
                        ...importResult.errors.map(e => h('li', { text: e.path ? `${e.path}: ${e.message}` : e.message })))));
            return;
        }

        const pack = importResult.pack;
        const presetNames = Object.keys(pack.featurePresets || {});
        const saveBtn = button(
            i18n('Save to library'),
            () => { void handleSaveImportedPack(); },
            { ghost: true, small: true, disabled: Boolean(busyAction) },
        );
        saveBtn.dataset.ppImportSave = 'true';

        const applyBtn = button(
            i18n('Apply now'),
            () => { void handleApplyPack(pack, { markActive: false }); },
            { primary: true, small: true, disabled: Boolean(busyAction) },
        );
        applyBtn.dataset.ppImportApply = 'true';

        put(container,
            h('div', { class: 'wb-pp-preview', dataset: { ppImportPreview: 'true' } },
                h('div', { class: 'wb-pp-card-head' },
                    h('div', { class: 'wb-pp-card-title-wrap' },
                        h('strong', { text: pack.meta.name }),
                        pillTag(presetPackKindLabel(pack.kind, registry), 'ok')),
                    pack.meta.author ? h('span', { class: 'wb-note', text: i18nFormat('By ${0}', pack.meta.author) }) : null),
                pack.meta.description ? h('p', { class: 'wb-pp-card-desc', text: pack.meta.description }) : null,
                h('div', { class: 'wb-note', text: summarizePresetPack(pack, registry) }),
                presetNames.length > 0
                    ? h('div', { class: 'wb-note', text: i18nFormat('Bundled feature presets (will not switch your active main chat preset): ${0}', presetNames.join(', ')) })
                    : null,
                importResult.stripped.length > 0
                    ? h('div', { class: 'wb-note', text: i18nFormat('Automatically stripped ${0} secret or local-binding field(s).', importResult.stripped.length) })
                    : null),
            importResult.warnings.length > 0
                ? h('div', { class: 'wb-pp-alert is-warn', dataset: { ppImportWarnings: 'true' } },
                    h('strong', { text: i18n('Notices') }),
                    h('ul', { class: 'wb-pp-msg-list' }, ...importResult.warnings.map(w => h('li', { text: w }))))
                : null,
            h('div', { class: 'wb-pp-actions-row' }, applyBtn, saveBtn));
    }

    function renderExportTab() {
        const kindSelect = createLukerSelect({
            options: availableKinds.map(k => ({
                value: k,
                label: presetPackKindLabel(k, registry),
            })),
            value: exportKind,
            ariaLabel: i18n('Pack scope'),
            className: 'wb-pp-select',
            selectClassName: 'lw-select',
            dataset: { ppExportKind: 'true' },
            translate: i18n,
            onChange: (val) => {
                exportKind = val;
                paint();
            },
        });
        exportKindSelect = kindSelect;

        const nameInput = h('input', {
            type: 'text',
            class: 'wb-pp-input',
            value: exportName,
            placeholder: presetPackKindLabel(exportKind, registry),
            dataset: { ppExportName: 'true' },
            onInput: (ev) => { exportName = ev.target.value; },
        });
        const authorInput = h('input', {
            type: 'text',
            class: 'wb-pp-input',
            value: exportAuthor,
            placeholder: i18n('Optional author name'),
            dataset: { ppExportAuthor: 'true' },
            onInput: (ev) => { exportAuthor = ev.target.value; },
        });
        const tagsInput = h('input', {
            type: 'text',
            class: 'wb-pp-input',
            value: exportTagsText,
            placeholder: i18n('Comma-separated tags (optional)'),
            dataset: { ppExportTags: 'true' },
            onInput: (ev) => { exportTagsText = ev.target.value; },
        });
        const descInput = h('textarea', {
            class: 'wb-pp-textarea',
            rows: '2',
            placeholder: i18n('Short description of what this pack tunes (optional)'),
            dataset: { ppExportDesc: 'true' },
            onInput: (ev) => { exportDescription = ev.target.value; },
        });
        descInput.value = exportDescription;

        const includePresetsCheck = h('input', {
            type: 'checkbox',
            checked: exportIncludePresets ? 'checked' : null,
            dataset: { ppExportPresets: 'true' },
            onChange: (ev) => { exportIncludePresets = Boolean(ev.target.checked); },
        });
        includePresetsCheck.checked = exportIncludePresets;

        const saveBtn = button(
            i18n('Save to library'),
            () => { void handleExportSave(); },
            { ghost: true, small: true, disabled: Boolean(busyAction) },
        );
        saveBtn.dataset.ppExportSave = 'true';

        const dlBtn = button(
            i18n('Download .json'),
            () => { void handleExportDownload(); },
            { primary: true, small: true, iconName: 'download', disabled: Boolean(busyAction) },
        );
        dlBtn.dataset.ppExportDownload = 'true';

        return h('div', { class: 'wb-pp-pane', dataset: { ppPane: 'export' } },
            h('div', { class: 'wb-pp-grid' },
                h('label', { class: 'wb-pp-field' },
                    h('span', { class: 'wb-pp-label', text: i18n('Pack scope') }),
                    kindSelect),
                h('label', { class: 'wb-pp-field' },
                    h('span', { class: 'wb-pp-label', text: i18n('Pack name') }),
                    nameInput),
                h('label', { class: 'wb-pp-field' },
                    h('span', { class: 'wb-pp-label', text: i18n('Author') }),
                    authorInput),
                h('label', { class: 'wb-pp-field' },
                    h('span', { class: 'wb-pp-label', text: i18n('Tags') }),
                    tagsInput)),
            h('label', { class: 'wb-pp-field' },
                h('span', { class: 'wb-pp-label', text: i18n('Description') }),
                descInput),
            exportKind === 'bundle' && moduleFeatures.length > 0
                ? h('div', { class: 'wb-pp-field' },
                    h('span', { class: 'wb-pp-label', text: i18n('Modules to include') }),
                    h('div', { class: 'wb-pp-checks' },
                        ...moduleFeatures.map((mod) => {
                            const cb = h('input', {
                                type: 'checkbox',
                                checked: selectedExportModules.has(mod.kind) ? 'checked' : null,
                                onChange: (ev) => {
                                    if (ev.target.checked) selectedExportModules.add(mod.kind);
                                    else selectedExportModules.delete(mod.kind);
                                },
                            });
                            cb.checked = selectedExportModules.has(mod.kind);
                            return h('label', { class: 'wb-pp-check' }, cb, h('span', { text: mod.label }));
                        })))
                : null,
            h('label', { class: 'wb-pp-check' },
                includePresetsCheck,
                h('span', { text: i18n('Bundle referenced custom feature presets (never includes API keys or your active main chat preset)') })),
            exportNotice
                ? h('div', { class: 'wb-pp-alert is-ok', dataset: { ppExportNotice: 'true' }, text: exportNotice })
                : null,
            exportWarnings.length > 0
                ? h('div', { class: 'wb-pp-alert is-warn' },
                    h('ul', { class: 'wb-pp-msg-list' }, ...exportWarnings.map(w => h('li', { text: w }))))
                : null,
            h('div', { class: 'wb-pp-actions-row' }, dlBtn, saveBtn));
    }

    function paint() {
        if (closed) return;
        exportKindSelect?.destroy?.();
        exportKindSelect = null;
        clear(dialog);
        put(dialog,
            renderHeader(),
            renderTabs(),
            h('div', { class: 'wb-pp-body' },
                activeTab === 'library'
                    ? renderLibraryTab()
                    : (activeTab === 'import' ? renderImportTab() : renderExportTab())));
    }

    const modalHandle = { el: backdrop, close };
    host.appendChild(backdrop);
    paint();
    onMount?.(modalHandle);
    if (!closed) {
        await refreshLibrary();
    }

    return modalHandle;
}
