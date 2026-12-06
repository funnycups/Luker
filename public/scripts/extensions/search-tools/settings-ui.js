// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Search Tools settings: one declaration (lens-shared/settings-schema) that is
// registered with the Workbench, or rendered natively in the Extensions drawer
// when the Workbench is unavailable. Covers every setting: switches, search
// engine and its options, API key, background model, shared lorebook
// injection, run panel and agent prompt; runtime problems (function calling,
// post-processing, built-in web search) show as fix buttons with a live
// description. The stored-entries dialog is kept as before.

import { BUILTIN_PRESET_REFS } from '../../lib/builtin-presets.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import { createExternalFieldFocuser, summaryModelToLines } from '../../lens-shared/behavior-summary.js';
import { openBuiltinPresetViewer } from '../../lens-shared/preset-examples.js';
import { confirmDialog } from '../../lens-shared/ui.js';
import { createEmitter } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { restoreObjectInPlace } from '../../lens-shared/model/settings-backup.js';
import { clampInt, deepStripSecrets, isPlainObject } from '../../lens-shared/model/pack-utils.js';
import { createPresetRefCollector, sanitizeFeaturePresetRef } from '../../lens-shared/model/preset-refs.js';
import { buildSearchToolsLorebookSummary, buildSearchToolsMainSummary } from './behavior-summary-models.js';
import { SEARCH_PROVIDERS } from './providers.js';
import { applySearchTier, detectSearchTier } from './simple-presets.js';

const GEMINI_CHAT_COMPLETION_SOURCES = new Set(['makersuite', 'vertexai']);
const VALID_PROVIDER_ID_RE = /^[a-z0-9_-]{1,40}$/i;
const VALID_SAFE_SEARCH = new Set(['off', 'moderate', 'strict']);
const VALID_PACK_PROVIDERS = new Set(['ddg', 'tavily', 'serper', 'brave', 'searxng', 'jina', 'custom']);

export function createSearchToolsSettingsUi(deps) {
    const {
        DEFAULT_SETTINGS,
        MODULE_NAME,
        UI_BLOCK_ID,
        clampInteger,
        ensureSharedLorebook,
        escapeHtml,
        getAvailableSearchProviders,
        getContext,
        getProviderDefinition,
        getSettings,
        hasConfiguredSecret,
        i18n,
        i18nFormat: rawI18nFormat,
        listManagedEntries,
        manuallyDeleteManagedEntries,
        manuallyResetManagedEntries,
        getManagedEntriesSnapshot,
        POPUP_TYPE,
        Popup,
        normalizeFieldValue,
        normalizeLorebookPosition,
        normalizeLorebookRole,
        normalizeProvider,
        normalizeWhitespace,
        saveSettingsDebounced,
        showRunPanel,
        syncSharedLorebookForCurrentChat,
        syncSharedLorebookForLoadedChat,
        world_info_position,
    } = deps;

    const i18nFormat = typeof rawI18nFormat === 'function'
        ? rawI18nFormat
        : (template, ...values) => String(i18n(template) ?? '').replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
    const T = (text) => () => i18n(text);
    const externalFieldFocuser = createExternalFieldFocuser();
    const emitter = createEmitter();
    let statusText = '';
    let mounted = null;

    function readChatCompletionRuntime(context = getContext()) {
        const chatSettings = context?.chatCompletionSettings;
        const hasChatSettings = Boolean(chatSettings && typeof chatSettings === 'object');
        const rawMainApi = typeof context?.mainApi === 'string' ? context.mainApi.trim() : undefined;
        if (!hasChatSettings) {
            return { hasChatSettings: false, mainApi: rawMainApi, chatCompletionSource: '', functionCallingEnabled: undefined, promptPostProcessing: undefined, nativeWebSearchEnabled: undefined };
        }
        return {
            hasChatSettings: true,
            mainApi: rawMainApi || 'openai',
            chatCompletionSource: String(chatSettings.chat_completion_source ?? '').trim(),
            functionCallingEnabled: Boolean(chatSettings.function_calling),
            promptPostProcessing: String(chatSettings.custom_prompt_post_processing ?? '').trim(),
            nativeWebSearchEnabled: Boolean(chatSettings.enable_web_search),
        };
    }

    /** Runtime problems that stop the main model from using the search tools. */
    function runtimeProblems() {
        const settings = getSettings();
        if (!settings.enabled) return {};
        const runtime = readChatCompletionRuntime();
        const mainApi = typeof runtime.mainApi === 'string' ? runtime.mainApi.trim().toLowerCase() : '';
        const nonChat = Boolean(mainApi) && mainApi !== 'openai';
        return {
            nonChat,
            functionCallingOff: !nonChat && runtime.functionCallingEnabled === false,
            singlePostProcessing: !nonChat && String(runtime.promptPostProcessing || '').toLowerCase() === 'single',
            nativeWebSearch: !nonChat && runtime.nativeWebSearchEnabled === true && !GEMINI_CHAT_COMPLETION_SOURCES.has(runtime.chatCompletionSource.toLowerCase()),
        };
    }

    function triggerInput(id, value) {
        if (typeof document === 'undefined') return;
        const el = document.getElementById(id);
        if (!el || el.type !== 'checkbox') return;
        el.checked = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function summaryState() {
        const settings = getSettings();
        const context = getContext();
        const runtime = readChatCompletionRuntime(context);
        const provider = normalizeProvider(settings.provider);
        const definition = getProviderDefinition(provider);
        const cmState = context?.getExtensionApi?.('connection-manager')?.getState?.() || {};
        return {
            ...settings,
            provider,
            providerLabel: i18n(definition.label),
            hasApiKey: definition.secretKey ? hasConfiguredSecret(definition.secretKey) : true,
            baseUrl: settings.providers?.[provider]?.baseUrl,
            globalAuxiliaryProfile: cmState.auxiliaryProfile || '',
            globalAuxiliaryPreset: cmState.auxiliaryPreset || '',
            presets: context?.getPresetManager?.('openai')?.getAllPresets?.() || null,
            mainApi: runtime.mainApi,
            chatCompletionSource: runtime.chatCompletionSource,
            functionCallingEnabled: runtime.functionCallingEnabled,
            promptPostProcessing: runtime.promptPostProcessing,
            nativeWebSearchEnabled: runtime.nativeWebSearchEnabled,
            positions: world_info_position,
            uiMode: 'advanced',
            i18n,
        };
    }

    const summaryText = (builder) => () => summaryModelToLines(builder(summaryState())).join('\n\n');

    // ---- status line --------------------------------------------------------

    function updateUiStatus(text) {
        statusText = String(text || '');
        emitter.emit();
    }

    async function refreshUiStatusForCurrentChat() {
        const context = getContext();
        if (!context?.chatId && !context?.getCurrentChatId?.()) {
            updateUiStatus(i18n('No active chat.'));
            return;
        }
        try {
            const lorebook = await ensureSharedLorebook(context, false);
            const entryCount = lorebook?.data ? listManagedEntries(lorebook.data).length : 0;
            if (!lorebook?.bookName) {
                updateUiStatus(i18n('No shared search lorebook yet.'));
                return;
            }
            updateUiStatus(i18nFormat('Shared lorebook: ${0} | Managed search entries: ${1}', lorebook.bookName, entryCount));
        } catch (error) {
            console.warn(`[${MODULE_NAME}] Failed to refresh UI status`, error);
            updateUiStatus(i18n('Failed to inspect shared search lorebook.'));
        }
    }

    function buildPreviewText(content, limit = 320) {
        const text = String(content || '').replace(/\r\n?/g, '\n').trim();
        if (!text) return '';
        if (text.length <= limit) return text;
        return `${text.slice(0, limit - 1).trimEnd()}…`;
    }

    function renderEntriesList($container, entries) {
        const list = Array.isArray(entries) ? entries : [];
        const $list = $container.find('.luker-stm-list');
        const $empty = $container.find('.luker-stm-empty');
        const $count = $container.find('.luker-stm-count');
        const $selectAll = $container.find('.luker-stm-select-all');
        const $deleteSelected = $container.find('.luker-stm-delete-selected');
        const $resetAll = $container.find('.luker-stm-reset-all');

        $count.text(`${i18n('Total')}: ${list.length}`);
        $selectAll.prop('checked', false);
        $selectAll.prop('disabled', list.length === 0);
        $deleteSelected.toggleClass('disabled', true);
        $resetAll.toggleClass('disabled', list.length === 0);

        if (list.length === 0) {
            $list.empty();
            $empty.show();
            return;
        }
        $empty.hide();

        const fragments = list.map((entry) => {
            const keywords = Array.isArray(entry.keywords)
                ? entry.keywords.filter((k) => String(k || '').trim() !== '')
                : [];
            const keywordsHtml = keywords.length
                ? `<div class="luker-stm-keys">${keywords.map((k) => `<span class="luker-stm-tag">${escapeHtml(k)}</span>`).join('')}</div>`
                : '';
            const previewHtml = entry.content
                ? `<div class="luker-stm-content">${escapeHtml(buildPreviewText(entry.content))}</div>`
                : '';
            const alwaysFlag = entry.alwaysInject
                ? `<span class="luker-stm-flag" title="${escapeHtml(i18n('Always inject'))}">${escapeHtml(i18n('Always'))}</span>`
                : '';
            return `
<div class="luker-stm-card" data-entry-id="${escapeHtml(entry.entryId)}">
    <div class="luker-stm-card-head">
        <label class="checkbox_label" style="margin: 0;">
            <input type="checkbox" class="luker-stm-row-check" />
        </label>
        <div class="luker-stm-title">${escapeHtml(entry.title || entry.entryId)}${alwaysFlag}</div>
        <div class="luker-stm-actions">
            <div class="menu_button menu_button_small caution luker-stm-row-delete">${escapeHtml(i18n('Delete'))}</div>
        </div>
    </div>
    ${keywordsHtml}
    ${previewHtml}
</div>`;
        });
        $list.html(fragments.join(''));
    }

    function updateBulkButtonsEnabled($container) {
        const checkedCount = $container.find('.luker-stm-row-check:checked').length;
        $container.find('.luker-stm-delete-selected').toggleClass('disabled', checkedCount === 0);
        const totalCount = $container.find('.luker-stm-row-check').length;
        const allChecked = totalCount > 0 && checkedCount === totalCount;
        $container.find('.luker-stm-select-all').prop('checked', allChecked);
    }

    async function openManageEntriesDialog() {
        const context = getContext();
        if (!context?.chatId && !context?.getCurrentChatId?.()) {
            if (typeof toastr !== 'undefined') {
                toastr.info(i18n('No active chat.'));
            }
            return;
        }

        const initialHtml = `
<div class="luker-stm-entries">
    <h3 style="margin-top: 0;">${escapeHtml(i18n('Manage stored search entries'))}</h3>
    <div class="luker-stm-intro">${escapeHtml(i18n('Remove entries that are no longer relevant. Changes apply to the current chat.'))}</div>
    <div class="luker-stm-toolbar">
        <label class="checkbox_label" style="margin: 0;">
            <input type="checkbox" class="luker-stm-select-all" />
            <span>${escapeHtml(i18n('Select all'))}</span>
        </label>
        <span class="luker-stm-count"></span>
        <span class="luker-stm-toolbar-spacer"></span>
        <div class="menu_button menu_button_small luker-stm-caution luker-stm-delete-selected disabled">${escapeHtml(i18n('Delete selected'))}</div>
        <div class="menu_button menu_button_small luker-stm-caution luker-stm-reset-all">${escapeHtml(i18n('Reset all'))}</div>
    </div>
    <div class="luker-stm-list"></div>
    <div class="luker-stm-empty" style="display: none;">${escapeHtml(i18n('No managed search entries in this chat.'))}</div>
</div>`;

        const popup = new Popup(initialHtml, POPUP_TYPE.DISPLAY, '', {
            wide: true,
            large: true,
            allowVerticalScrolling: true,
            okButton: i18n('Close'),
            cancelButton: false,
        });

        let busy = false;

        function getRoot() {
            return jQuery(popup.content).find('.luker-stm-entries');
        }

        function refresh() {
            renderEntriesList(getRoot(), getManagedEntriesSnapshot());
        }

        async function runMutation(mutationFn, confirmConfig) {
            if (busy) return;
            busy = true;
            try {
                if (confirmConfig) {
                    const cfg = typeof confirmConfig === 'string'
                        ? { title: i18n('Manage stored search entries'), message: confirmConfig, okLabel: i18n('Delete') }
                        : confirmConfig;
                    const dialogHost = popup.dlg || popup.content?.closest?.('dialog') || document.body;
                    const approved = await confirmDialog(dialogHost, {
                        title: cfg.title || i18n('Manage stored search entries'),
                        message: cfg.message || '',
                        okLabel: cfg.okLabel || i18n('Delete'),
                        cancelLabel: i18n('Cancel'),
                        danger: true,
                    });
                    if (!approved) return;
                }
                await mutationFn();
                refresh();
                void refreshUiStatusForCurrentChat();
            } catch (error) {
                console.warn(`[${MODULE_NAME}] Manage entries mutation failed`, error);
                if (typeof toastr !== 'undefined') {
                    toastr.error(i18n('Failed to update managed entries. See console for details.'));
                }
            } finally {
                busy = false;
            }
        }

        const $root = getRoot();

        $root.on('change', '.luker-stm-select-all', function () {
            const checked = jQuery(this).prop('checked');
            $root.find('.luker-stm-row-check').prop('checked', checked);
            updateBulkButtonsEnabled($root);
        });

        $root.on('change', '.luker-stm-row-check', function () {
            updateBulkButtonsEnabled($root);
        });

        $root.on('click', '.luker-stm-row-delete', function () {
            const entryId = jQuery(this).closest('.luker-stm-card').data('entry-id');
            if (!entryId) return;
            void runMutation(async () => {
                await manuallyDeleteManagedEntries(getContext(), [String(entryId)]);
            });
        });

        $root.on('click', '.luker-stm-delete-selected', function () {
            if (jQuery(this).hasClass('disabled')) return;
            const ids = $root.find('.luker-stm-row-check:checked')
                .map((_, el) => jQuery(el).closest('.luker-stm-card').data('entry-id'))
                .get()
                .map((value) => String(value || ''))
                .filter(Boolean);
            if (ids.length === 0) return;
            void runMutation(
                async () => { await manuallyDeleteManagedEntries(getContext(), ids); },
                {
                    title: i18n('Delete selected'),
                    message: ids.length === 1
                        ? i18n('Delete 1 selected search entry? This cannot be undone for the current chat.')
                        : i18n('Delete {count} selected search entries? This cannot be undone for the current chat.').replace('{count}', String(ids.length)),
                    okLabel: i18n('Delete'),
                },
            );
        });

        $root.on('click', '.luker-stm-reset-all', function () {
            if (jQuery(this).hasClass('disabled')) return;
            void runMutation(
                async () => { await manuallyResetManagedEntries(getContext()); },
                {
                    title: i18n('Reset all'),
                    message: i18n('Remove ALL managed search entries from this chat? This cannot be undone.'),
                    okLabel: i18n('Reset all'),
                },
            );
        });

        refresh();
        await popup.show();
    }

    // ---- store --------------------------------------------------------------

    const LOREBOOK_KEYS = new Set(['lorebookPosition', 'lorebookDepth', 'lorebookRole', 'lorebookEntryOrder']);

    function providerField(path) {
        const m = /^providers\.([a-z0-9_-]+)\.([A-Za-z0-9_]+)$/i.exec(path);
        if (!m) return null;
        const definition = getProviderDefinition(m[1]);
        if (!definition || definition.id !== m[1]) return null;
        const field = definition.fields.find(f => f.key === m[2]);
        return field ? { definition, field } : null;
    }

    function readPath(path) {
        const settings = getSettings();
        if (path === 'runDock.autoOpen') return Boolean(getContext()?.runPanel?.getRunDockPrefs?.()?.autoOpen ?? true);
        if (path === 'runDock.defaultSize') return getContext()?.runPanel?.getRunDockPrefs?.()?.defaultSize === 'large' ? 'large' : 'small';
        if (path === 'apiKey') return '';
        const pf = providerField(path);
        if (pf) return settings.providers?.[pf.definition.id]?.[pf.field.key];
        return path.split('.').reduce((obj, key) => (obj && typeof obj === 'object' ? obj[key] : undefined), settings);
    }

    function writePath(path, raw) {
        const settings = getSettings();
        const context = getContext();
        if (path === 'runDock.autoOpen') {
            context?.runPanel?.setRunDockPrefs?.({ autoOpen: Boolean(raw) });
            return;
        }
        if (path === 'runDock.defaultSize') {
            context?.runPanel?.setRunDockPrefs?.({ defaultSize: raw === 'large' ? 'large' : 'small' });
            return;
        }
        const pf = providerField(path);
        if (pf) {
            settings.providers = isPlainObject(settings.providers) ? settings.providers : {};
            settings.providers[pf.definition.id] = isPlainObject(settings.providers[pf.definition.id]) ? settings.providers[pf.definition.id] : {};
            settings.providers[pf.definition.id][pf.field.key] = normalizeFieldValue(pf.field, raw);
        } else if (path === 'enabled' || path === 'preRequestEnabled') {
            settings[path] = Boolean(raw);
            void syncSharedLorebookForCurrentChat(context);
        } else if (path === 'provider') {
            settings.provider = normalizeProvider(raw);
        } else if (path === 'defaultMaxResults') {
            settings.defaultMaxResults = clampInteger(raw, 1, 20, DEFAULT_SETTINGS.defaultMaxResults);
        } else if (path === 'defaultVisitMaxChars') {
            settings.defaultVisitMaxChars = clampInteger(raw, 0, 50000, DEFAULT_SETTINGS.defaultVisitMaxChars);
        } else if (path === 'agentApiPresetName' || path === 'agentPresetName') {
            settings[path] = normalizeWhitespace(raw);
        } else if (path === 'toolCallRetryMax') {
            settings.toolCallRetryMax = normalizeToolCallRetryMax(raw, DEFAULT_SETTINGS.toolCallRetryMax);
        } else if (path === 'lorebookPosition') {
            settings.lorebookPosition = normalizeLorebookPosition(raw);
        } else if (path === 'lorebookRole') {
            settings.lorebookRole = normalizeLorebookRole(raw);
        } else if (path === 'lorebookDepth') {
            settings.lorebookDepth = clampInteger(raw, 0, 9999, DEFAULT_SETTINGS.lorebookDepth);
        } else if (path === 'lorebookEntryOrder') {
            settings.lorebookEntryOrder = clampInteger(raw, 0, 20000, DEFAULT_SETTINGS.lorebookEntryOrder);
        } else if (path === 'agentSystemPrompt') {
            settings.agentSystemPrompt = String(raw ?? '');
        } else if (path === 'includeWorldInfoWithPreset') {
            settings.includeWorldInfoWithPreset = Boolean(raw);
        } else if (path === 'safeSearch') {
            settings.safeSearch = VALID_SAFE_SEARCH.has(raw) ? raw : 'moderate';
        } else {
            settings[path] = raw;
        }
        if (LOREBOOK_KEYS.has(path)) void syncSharedLorebookForLoadedChat(context);
        saveSettingsDebounced();
    }

    const store = Object.freeze({
        get: readPath,
        set(path, value) {
            writePath(path, value);
            emitter.emit();
        },
        subscribe(listener) {
            const off = emitter.subscribe(listener);
            const c = getContext();
            const events = [c?.eventTypes?.SETTINGS_UPDATED, c?.eventTypes?.MAIN_API_CHANGED, c?.eventTypes?.CHATCOMPLETION_SOURCE_CHANGED, c?.eventTypes?.SECRET_WRITTEN, c?.eventTypes?.SECRET_DELETED].filter(Boolean);
            for (const evt of events) c.eventSource?.on?.(evt, listener);
            const offDock = c?.runPanel?.subscribeRunDockPrefs?.(listener) || null;
            return () => {
                off();
                for (const evt of events) c.eventSource?.removeListener?.(evt, listener);
                if (typeof offDock === 'function') offDock();
            };
        },
    });

    // ---- fields -------------------------------------------------------------

    function providerOptions() {
        return getAvailableSearchProviders().map(p => ({ value: p.id, label: () => i18n(p.label) }));
    }

    function providerFields() {
        const out = [];
        for (const definition of SEARCH_PROVIDERS) {
            for (const field of definition.fields) {
                const key = `providers.${definition.id}.${field.key}`;
                const base = {
                    key,
                    label: T(field.label),
                    visibleWhen: (s) => normalizeProvider(s.provider) === definition.id,
                };
                if (field.type === 'select') {
                    out.push({ ...base, type: 'select', options: field.options.map(([value, label]) => ({ value, label: T(label) })) });
                } else if (field.type === 'checkbox') {
                    out.push({ ...base, type: 'toggle' });
                } else if (field.type === 'number') {
                    out.push({ ...base, type: 'number', min: field.min, max: field.max });
                } else {
                    out.push({ ...base, type: 'text', placeholder: field.placeholder || '' });
                }
            }
        }
        return out;
    }

    function apiKeyField() {
        return {
            type: 'custom',
            label: T('API key'),
            visibleWhen: (s) => Boolean(getProviderDefinition(normalizeProvider(s.provider))?.secretKey),
            describe: (s) => {
                const def = getProviderDefinition(normalizeProvider(s.provider));
                if (!def?.secretKey) return '';
                return hasConfiguredSecret(def.secretKey) ? i18n('Key saved') : i18n('Key missing');
            },
            mount(host, { state }) {
                const btn = document.createElement('div');
                btn.className = 'menu_button menu_button_icon manage-api-keys';
                btn.setAttribute('role', 'button');
                btn.tabIndex = 0;
                const icon = document.createElement('i');
                icon.className = 'fa-solid fa-key';
                const label = document.createElement('span');
                label.textContent = i18n('Manage API key');
                btn.append(icon, label);
                host.append(btn);
                const update = (s = state()) => {
                    btn.dataset.key = getProviderDefinition(normalizeProvider(s.provider))?.secretKey || '';
                };
                update();
                return { update, destroy: () => btn.remove() };
            },
        };
    }

    const problems = () => runtimeProblems();

    function buildDef() {
        return {
            apiVersion: 1,
            id: 'search-tools',
            extension: 'search-tools',
            title: T('Web Search'),
            description: T('Let the AI look up online information when needed'),
            icon: 'globe',
            tone: 'other',
            order: 20,
            store,
            master: { key: 'enabled', label: T('Expose tools to main model') },
            status: (s) => {
                if (!s.enabled && !s.preRequestEnabled) return i18n('Off');
                const def = getProviderDefinition(normalizeProvider(s.provider));
                return [i18n(def.label), s.preRequestEnabled ? i18n('Search before reply') : '', statusText].filter(Boolean).join(' · ');
            },
            groups: [
                {
                    id: 'basic',
                    title: T('Common'),
                    simple: true,
                    help: summaryText(buildSearchToolsMainSummary),
                    fields: [
                        {
                            type: 'button',
                            label: T('Enable function calling'),
                            visibleWhen: () => Boolean(problems().functionCallingOff),
                            describe: () => i18n('Function calling is off — the main model cannot use web search yet'),
                            help: T('Function calling is disabled in Chat Completion settings — the main model cannot see or invoke web search tools until it is enabled.'),
                            run: () => {
                                const chat = getContext()?.chatCompletionSettings;
                                if (chat && typeof chat === 'object') chat.function_calling = true;
                                triggerInput('openai_function_calling', true);
                                saveSettingsDebounced();
                                emitter.emit();
                                globalThis.toastr?.success?.(i18n('Function calling enabled.'));
                            },
                        },
                        {
                            type: 'button',
                            label: T('Open prompt post-processing setting'),
                            visibleWhen: () => Boolean(problems().singlePostProcessing),
                            describe: () => i18n('Single user message mode disables tool calling'),
                            help: T('Prompt post-processing is set to "Single user message", which disables tool calling — switch it to None or Merge consecutive roles in API settings.'),
                            run: () => {
                                const target = document.getElementById('custom_prompt_post_processing');
                                if (target) externalFieldFocuser.focus(target);
                            },
                        },
                        {
                            type: 'button',
                            label: T('Disable model built-in web search'),
                            visibleWhen: () => Boolean(problems().nativeWebSearch),
                            describe: () => i18n('Built-in web search is also on — duplicate searches and extra fees'),
                            help: T('Model built-in web search is also enabled — this may cause duplicate web searches and extra fees.'),
                            run: () => {
                                const chat = getContext()?.chatCompletionSettings;
                                if (chat && typeof chat === 'object') chat.enable_web_search = false;
                                triggerInput('openai_enable_web_search', false);
                                saveSettingsDebounced();
                                emitter.emit();
                                globalThis.toastr?.success?.(i18n('Model built-in web search disabled.'));
                            },
                        },
                        { key: 'preRequestEnabled', type: 'toggle', label: T('Search before each reply'), help: T('A background search agent looks things up before every reply and writes what is useful into a shared lorebook. Costs one extra model call per reply.') },
                        { key: 'provider', type: 'select', label: T('Search engine'), options: providerOptions },
                        apiKeyField(),
                    ],
                },
                {
                    id: 'engine',
                    title: T('Search engine options'),
                    collapsed: true,
                    fields: [
                        { key: 'defaultMaxResults', type: 'number', label: T('Default max results'), min: 1, max: 20 },
                        { key: 'defaultVisitMaxChars', type: 'number', label: T('Max characters read per page'), min: 0, max: 50000 },
                        ...providerFields(),
                    ],
                },
                {
                    id: 'agent',
                    title: T('Background search agent'),
                    collapsed: true,
                    visibleWhen: (s) => Boolean(s.preRequestEnabled),
                    fields: [
                        { key: 'agentApiPresetName', type: 'connection-profile', label: T('Agent API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                        { key: 'agentPresetName', type: 'preset-ref', label: T('Agent preset'), builtin: 'plugin-only' },
                        {
                            type: 'button',
                            label: T('View built-in preset'),
                            run: () => openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                                deriveMode: 'jailbreak-only',
                                context: getContext(),
                                onCopied: (savedName) => store.set('agentPresetName', savedName),
                            }),
                        },
                        { key: 'includeWorldInfoWithPreset', type: 'toggle', label: T('Include world info in agent requests') },
                        { key: 'toolCallRetryMax', type: 'number', label: T('Tool-call retries'), min: 0, max: 10 },
                        { key: 'agentSystemPrompt', type: 'textarea', rows: 8, label: T('Agent system prompt') },
                        {
                            type: 'button',
                            label: T('Reset agent prompt'),
                            run: async () => {
                                const ok = await Popup?.show?.confirm?.(i18n('Reset agent prompt'), i18n('Reset agent prompt to default? This will overwrite the current agent system prompt.'))
                                    ?? globalThis.confirm?.(i18n('Reset agent prompt to default? This will overwrite the current agent system prompt.'));
                                if (ok) store.set('agentSystemPrompt', DEFAULT_SETTINGS.agentSystemPrompt);
                            },
                        },
                    ],
                },
                {
                    id: 'lorebook',
                    title: T('Shared lorebook injection'),
                    collapsed: true,
                    help: summaryText(buildSearchToolsLorebookSummary),
                    fields: [
                        {
                            key: 'lorebookPosition',
                            type: 'select',
                            label: T('Injection position'),
                            options: () => [
                                [world_info_position.before, 'Before Character Definitions'], [world_info_position.after, 'After Character Definitions'],
                                [world_info_position.ANTop, 'Before Author\'s Note'], [world_info_position.ANBottom, 'After Author\'s Note'],
                                [world_info_position.EMTop, 'Before Example Messages'], [world_info_position.EMBottom, 'After Example Messages'],
                                [world_info_position.atDepth, 'At Chat Depth'],
                            ].map(([value, label]) => ({ value, label: T(label) })),
                        },
                        { key: 'lorebookDepth', type: 'number', label: T('Injection depth'), min: 0, max: 9999, visibleWhen: s => Number(s.lorebookPosition) === Number(world_info_position.atDepth) },
                        {
                            key: 'lorebookRole',
                            type: 'select',
                            label: T('Injection role'),
                            options: () => {
                                const r = getContext()?.constants?.promptRoles || { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
                                return [[r.SYSTEM, 'System'], [r.USER, 'User'], [r.ASSISTANT, 'Assistant']].map(([value, label]) => ({ value, label: T(label) }));
                            },
                            visibleWhen: s => Number(s.lorebookPosition) === Number(world_info_position.atDepth),
                        },
                        { key: 'lorebookEntryOrder', type: 'number', label: T('Entry order'), min: 0, max: 20000 },
                        { type: 'button', label: T('Manage stored search entries'), run: () => openManageEntriesDialog() },
                    ],
                },
                {
                    id: 'runpanel',
                    title: T('Run panel'),
                    collapsed: true,
                    fields: [
                        { key: 'runDock.autoOpen', type: 'toggle', label: T('Open the run panel automatically') },
                        { key: 'runDock.defaultSize', type: 'segment', label: T('Run panel default size'), options: [{ value: 'small', label: T('Small') }, { value: 'large', label: T('Large') }] },
                        { type: 'button', label: T('Show run panel'), run: () => showRunPanel() },
                    ],
                },
            ],
            quickTiers: {
                label: T('Web Search'),
                help: T('Lets the AI look up real-world facts on demand. Free search works out of the box with Function Calling enabled.'),
                tiers: [
                    { id: 'off', label: T('Off (Simple)'), status: T('Not enabled'), apply: () => applySearchTier('off', store) },
                    { id: 'free-auto', label: T('Free search'), status: T('Ready-to-use free search'), apply: () => applySearchTier('free-auto', store) },
                    { id: 'pro-key', label: T('Pro search (Key)'), status: T('High-quality search (API key)'), apply: () => applySearchTier('pro-key', store) },
                    { id: 'auto-current', label: T('Auto search'), status: T('Custom advanced search'), hidden: true, apply: () => applySearchTier('auto-current', store) },
                ],
                detect: () => detectSearchTier(getSettings()),
                describe: () => {
                    const tier = detectSearchTier(getSettings());
                    if (tier === 'off') return i18n('Not enabled');
                    if (tier === 'free-auto') return i18n('Ready-to-use free search');
                    if (tier === 'pro-key') return i18n('High-quality search (API key)');
                    return i18n('Custom advanced search');
                },
                needsFunctionCalling: () => Boolean(getSettings().enabled),
                alerts: () => {
                    const tier = detectSearchTier(getSettings());
                    if (tier === 'pro-key' && !hasConfiguredSecret('api_key_tavily')) {
                        return [{
                            id: 'missing-key',
                            text: () => i18n('Tavily search API key is not configured yet'),
                            action: {
                                label: () => i18n('Configure Search API Key'),
                                run: () => {
                                    const btn = document.createElement('div');
                                    btn.className = 'manage-api-keys';
                                    btn.dataset.key = 'api_key_tavily';
                                    btn.style.display = 'none';
                                    document.body.append(btn);
                                    btn.click();
                                    btn.remove();
                                },
                            },
                        }];
                    }
                    return [];
                },
                capture: () => {
                    const s = getSettings();
                    return { enabled: Boolean(s.enabled), preRequestEnabled: Boolean(s.preRequestEnabled), provider: String(s.provider || 'ddg') };
                },
                restore: (_store, patch) => {
                    const s = getSettings();
                    for (const key of ['enabled', 'preRequestEnabled', 'provider']) {
                        if (!Object.hasOwn(patch, key)) continue;
                        if (patch[key] === undefined) delete s[key];
                        else s[key] = patch[key];
                    }
                    void syncSharedLorebookForCurrentChat(getContext());
                    saveSettingsDebounced();
                    emitter.emit();
                },
                check: () => {
                    const s = getSettings();
                    const missing = [];
                    if (typeof s.enabled !== 'boolean') missing.push('search_tools.enabled');
                    if (typeof s.preRequestEnabled !== 'boolean') missing.push('search_tools.preRequestEnabled');
                    if (typeof s.provider !== 'string') missing.push('search_tools.provider');
                    return { ok: missing.length === 0, missing };
                },
            },
            hooks: {
                wasConfiguredAtStartup: (read) => read(MODULE_NAME) !== undefined && read(MODULE_NAME) !== null,
                runPanelProducer: () => Boolean(getSettings().preRequestEnabled),
                // the pre-request agent searches even when the tools are not exposed to the main model
                isActive: () => Boolean(getSettings().enabled || getSettings().preRequestEnabled),
                aiSlots: [{
                    id: 'searchAgent',
                    label: () => i18n('Web Search · Background organizer'),
                    note: () => i18n('Organizes fetched web snippets or runs pre-request fact-checking'),
                    connection: { key: 'agentApiPresetName', kind: 'chat' },
                    preset: { key: 'agentPresetName' },
                }],
                backup: searchBackupHook(),
                presetPack: searchPresetPackHook(),
                askSnapshot: () => {
                    const s = getSettings();
                    return {
                        enabled: Boolean(s.enabled),
                        preRequestEnabled: Boolean(s.preRequestEnabled),
                        provider: String(s.provider || ''),
                        lorebookPosition: s.lorebookPosition ?? null,
                        lorebookDepth: s.lorebookDepth ?? null,
                    };
                },
            },
        };
    }

    // ---- workbench hooks ----------------------------------------------------

    function searchBackupHook() {
        return {
            sections: [MODULE_NAME],
            export: () => ({ [MODULE_NAME]: JSON.parse(JSON.stringify(getSettings())) }),
            normalize(sections, { strict = false } = {}) {
                const block = sections[MODULE_NAME];
                if (!isPlainObject(block)) return {};
                const fail = () => {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                };
                for (const key of ['enabled', 'preRequestEnabled', 'includeWorldInfoWithPreset']) {
                    if (block[key] !== undefined && typeof block[key] !== 'boolean') {
                        fail();
                        delete block[key];
                    }
                }
                if (block.provider !== undefined && (typeof block.provider !== 'string' || !VALID_PROVIDER_ID_RE.test(block.provider))) {
                    fail();
                    delete block.provider;
                }
                if (block.safeSearch !== undefined && !VALID_SAFE_SEARCH.has(block.safeSearch)) {
                    fail();
                    delete block.safeSearch;
                }
                return { [MODULE_NAME]: block };
            },
            import(_store, sections, { preserveLocalBindings = false } = {}) {
                if (!isPlainObject(sections[MODULE_NAME])) return;
                const ext = getContext().extensionSettings;
                ext[MODULE_NAME] = restoreObjectInPlace(ext[MODULE_NAME], sections[MODULE_NAME], { preserveLocalBindings });
                void syncSharedLorebookForCurrentChat(getContext());
                saveSettingsDebounced();
                emitter.emit();
            },
            presetRefs(sections) {
                const list = [];
                createPresetRefCollector(list)(sections[MODULE_NAME]?.agentPresetName);
                return list;
            },
            remapPresetRefs(sections, remap) {
                const block = sections[MODULE_NAME];
                if (isPlainObject(block) && typeof block.agentPresetName === 'string' && block.agentPresetName.trim()) {
                    block.agentPresetName = remap(block.agentPresetName);
                }
            },
            summary: (sections) => ({ enabled: Boolean(sections[MODULE_NAME]?.enabled || sections[MODULE_NAME]?.preRequestEnabled) }),
        };
    }

    function searchPresetPackHook() {
        return {
            kind: 'search',
            label: () => i18n('Web Search'),
            validate(raw, { path, errors, stripped }) {
                if (!isPlainObject(raw)) {
                    errors.push({ code: 'invalid_payload', path, message: '联网搜索配置（payload）必须是对象。' });
                    return null;
                }
                deepStripSecrets(raw, path, stripped);
                const out = {};
                if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
                if (typeof raw.preRequestEnabled === 'boolean') out.preRequestEnabled = raw.preRequestEnabled;
                if (typeof raw.functionCalling === 'boolean') out.functionCalling = raw.functionCalling;
                if (raw.provider !== undefined) {
                    const provider = String(raw.provider || '').trim().toLowerCase();
                    if (!VALID_PACK_PROVIDERS.has(provider)) {
                        errors.push({ code: 'invalid_search_provider', path: `${path}.provider`, message: `不支持的搜索引擎：${raw.provider}` });
                        return null;
                    }
                    out.provider = provider;
                }
                if (raw.maxResults !== undefined) out.maxResults = clampInt(raw.maxResults, 1, 20, 5);
                if (raw.snippetLength !== undefined) out.snippetLength = clampInt(raw.snippetLength, 100, 4000, 600);
                if (isPlainObject(raw.presetBindings)) {
                    const agent = sanitizeFeaturePresetRef(raw.presetBindings.agent);
                    if (agent) out.presetBindings = { agent };
                }
                if (Object.keys(out).length === 0) {
                    errors.push({ code: 'empty_search_payload', path, message: '联网搜索预设包不包含有效配置项。' });
                    return null;
                }
                return out;
            },
            extract() {
                const st = getSettings();
                const rawProvider = String(st.provider || 'ddg').trim().toLowerCase();
                const out = {
                    enabled: Boolean(st.enabled),
                    preRequestEnabled: Boolean(st.preRequestEnabled),
                    provider: VALID_PACK_PROVIDERS.has(rawProvider) ? rawProvider : 'ddg',
                    functionCalling: Boolean(getContext()?.chatCompletionSettings?.function_calling),
                    maxResults: clampInt(st.maxResults, 1, 20, 5),
                    snippetLength: clampInt(st.snippetLength, 100, 4000, 600),
                };
                const agentRef = sanitizeFeaturePresetRef(st.agentPresetName);
                if (agentRef) out.presetBindings = { agent: agentRef };
                return out;
            },
            apply(_store, s, { remapPresetRef = (n) => n, isApplicablePresetRef = () => true } = {}) {
                const st = getSettings();
                if (typeof s.enabled === 'boolean') st.enabled = s.enabled;
                if (typeof s.preRequestEnabled === 'boolean') st.preRequestEnabled = s.preRequestEnabled;
                if (s.provider) st.provider = s.provider;
                if (s.maxResults !== undefined) st.maxResults = s.maxResults;
                if (s.snippetLength !== undefined) st.snippetLength = s.snippetLength;
                if (s.presetBindings?.agent) {
                    const mapped = remapPresetRef(s.presetBindings.agent);
                    if (isApplicablePresetRef(mapped)) st.agentPresetName = mapped;
                }
                void syncSharedLorebookForCurrentChat(getContext());
                saveSettingsDebounced();
                emitter.emit();
                return typeof s.functionCalling === 'boolean' ? { functionCalling: s.functionCalling } : null;
            },
            describe(s) {
                if (s.enabled === false && s.preRequestEnabled !== true) return '关闭联网搜索';
                const pMap = { ddg: '免密搜索 (DDG)', tavily: 'Tavily 精准搜索', serper: 'Serper', brave: 'Brave', searxng: 'SearXNG', jina: 'Jina', custom: '自定义' };
                return `${pMap[s.provider] || s.provider || '已启用'}${s.functionCalling ? ' · 联动函数调用' : ''}`;
            },
            presetRefs: (payload) => [payload?.presetBindings?.agent].filter(Boolean),
            readFeature: () => Boolean(getSettings().enabled || getSettings().preRequestEnabled),
            writeFeature: (_store, enabled) => {
                const st = getSettings();
                st.enabled = Boolean(enabled);
                if (!enabled) st.preRequestEnabled = false;
                void syncSharedLorebookForCurrentChat(getContext());
                saveSettingsDebounced();
                emitter.emit();
            },
        };
    }

    // ---- lifecycle ----------------------------------------------------------

    function ensureUi() {
        if (typeof document === 'undefined') return;
        if (mounted && document.getElementById(UI_BLOCK_ID)) {
            mounted.refresh();
            return;
        }
        mounted?.destroy?.();
        mounted = mountExtensionSettings(buildDef(), { host: '#extensions_settings2', id: UI_BLOCK_ID });
        void refreshUiStatusForCurrentChat();
    }

    function refreshRuntimeUi() {
        emitter.emit();
    }

    function destroy() {
        mounted?.destroy?.();
        mounted = null;
    }


    return {
        bindSettingsUi: () => mounted?.refresh?.(),
        destroy,
        ensureUi,
        refreshRuntimeUi,
        refreshUiStatusForCurrentChat,
        updateUiStatus,
    };
}
