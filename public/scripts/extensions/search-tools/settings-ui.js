import { BUILTIN_PRESET_IDS, BUILTIN_PRESET_REFS } from '../../lib/builtin-presets.js';
import { confirmDialog } from '../../lens-shared/ui.js';
import { openBuiltinPresetViewer, openPresetDerivation } from '../../lens-shared/preset-examples.js';
import { buildPluginGroupedPresetModel, getOpenAIPresetNames } from '../../lens-shared/preset-selectors.js';
import {
    destroyGroupedPresetSelect,
    enhanceGroupedPresetSelect,
    isGroupedPresetSelectActive,
    syncGroupedPresetSelect,
} from '../../lens-shared/grouped-preset-select.js';
import { normalizeToolCallRetryMax } from '/scripts/lib/iter-tool-calling.js';
import { createExternalFieldFocuser, mountBehaviorSummary } from '../../lens-shared/behavior-summary.js';
import { buildSearchToolsLorebookSummary, buildSearchToolsMainSummary } from './behavior-summary-models.js';
import {
    SEARCH_SIMPLE_PRESETS,
    applySearchSimplePreset,
    matchSearchSimplePreset,
} from './simple-presets.js';

const GEMINI_CHAT_COMPLETION_SOURCES = new Set(['makersuite', 'vertexai']);

const MAIN_SUMMARY_FIELDS = Object.freeze({
    enabled: { selector: '#search_tools_enabled', highlight: '.checkbox_label' },
    preRequestEnabled: { selector: '#search_tools_pre_request_enabled', highlight: '.checkbox_label' },
    provider: '#search_tools_provider',
    searxngBaseUrl: '#search_tools_field_baseUrl',
    defaultMaxResults: '#search_tools_default_max_results',
    defaultVisitMaxChars: '#search_tools_default_visit_max_chars',
    agentApiPresetName: '#search_tools_agent_api_preset_name',
    agentPresetName: '#search_tools_agent_preset_name',
    includeWorldInfoWithPreset: { selector: '#search_tools_include_world_info_with_preset', highlight: '.checkbox_label' },
    toolCallRetryMax: '#search_tools_tool_call_retry_max',
    agentSystemPrompt: '#search_tools_agent_system_prompt',
});

const LOREBOOK_SUMMARY_FIELDS = Object.freeze({
    enabled: { selector: '#search_tools_enabled', highlight: '.checkbox_label' },
    preRequestEnabled: { selector: '#search_tools_pre_request_enabled', highlight: '.checkbox_label' },
    lorebookPosition: '#search_tools_lorebook_position',
    lorebookDepth: { selector: '#search_tools_lorebook_depth', highlight: '#search_tools_lorebook_depth_block' },
    lorebookRole: { selector: '#search_tools_lorebook_role', highlight: '#search_tools_lorebook_role_block' },
    lorebookEntryOrder: '#search_tools_lorebook_entry_order',
});

export function createSearchToolsSettingsUi(deps) {
    const {
        DEFAULT_SETTINGS,
        MODULE_NAME,
        STATUS_ID,
        STYLE_ID,
        UI_BLOCK_ID,
        clampInteger,
        ensureSharedLorebook,
        escapeHtml,
        extension_prompt_roles,
        getAvailableSearchProviders,
        getConnectionProfileOptions,
        getContext,
        getOpenAIPresetOptions,
        getProviderDefinition,
        getProviderSettings,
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

    // 兼容未注入 i18nFormat 的极简单测上下文
    const i18nFormat = typeof rawI18nFormat === 'function'
        ? rawI18nFormat
        : (template, ...values) => String(i18n(template) ?? '').replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));

    const externalFieldFocuser = createExternalFieldFocuser();

    // 解析当前全局界面模式：宿主接入工作台时默认奶人版；
    // 无工作台上下文的旧单测环境回落为高级版以保持完整控件可见。
    function resolveUiMode(context = getContext()) {
        if (typeof context?.workbench?.getUiMode === 'function') {
            return context.workbench.getUiMode() === 'advanced' ? 'advanced' : 'simple';
        }
        const storedMode = context?.extensionSettings?.workbench?.uiMode;
        if (storedMode === 'simple' || storedMode === 'advanced') {
            return storedMode;
        }
        if (context?.workbench) {
            return 'simple';
        }
        return 'advanced';
    }

    // 通过 Luker 上下文只读聊天补全配置，严禁直接 import openai.js
    function readChatCompletionRuntime(context = getContext()) {
        const chatSettings = context?.chatCompletionSettings;
        const hasChatSettings = Boolean(chatSettings && typeof chatSettings === 'object');
        const rawMainApi = typeof context?.mainApi === 'string' ? context.mainApi.trim() : undefined;
        if (!hasChatSettings) {
            return {
                hasChatSettings: false,
                mainApi: rawMainApi,
                chatCompletionSource: '',
                functionCallingEnabled: undefined,
                promptPostProcessing: undefined,
                nativeWebSearchEnabled: undefined,
            };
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

    // Toggle the depth/role input blocks based on the current position
    // select — these settings only apply when position === atDepth
    // (`applyManagedEntriesToLorebook` writes them unconditionally to
    // the entry, but the ST world-info engine ignores non-atDepth entries'
    // depth/role at inject time). Showing the fields for other positions
    // implied they had an effect. Root-scoped so the helper works from
    // both the init hydrate step and the position change handler.
    function updateLorebookPositionVisibility(root) {
        const positionVal = Number(root.find('#search_tools_lorebook_position').val());
        const isAtDepth = positionVal === Number(world_info_position.atDepth);
        root.find('#search_tools_lorebook_depth_block').toggle(isAtDepth);
        root.find('#search_tools_lorebook_role_block').toggle(isAtDepth);
    }

    function renderSearchProviderOptions(selectedProvider = '') {
        const selected = normalizeProvider(selectedProvider);
        return getAvailableSearchProviders()
            .map(provider => `<option value="${escapeHtml(provider.id)}"${provider.id === selected ? ' selected' : ''}>${escapeHtml(i18n(provider.label))}</option>`)
            .join('');
    }

    function renderProviderField(field, value) {
        const id = `search_tools_field_${field.key}`;
        const label = escapeHtml(i18n(field.label));
        if (field.type === 'select') {
            const options = field.options
                .map(([optionValue, optionLabel]) => `<option value="${escapeHtml(optionValue)}"${optionValue === value ? ' selected' : ''}>${escapeHtml(i18n(optionLabel))}</option>`)
                .join('');
            return `<label for="${id}">${label}</label>
        <select id="${id}" class="text_pole" data-provider-field="${escapeHtml(field.key)}" data-field-type="select">
            ${options}
        </select>`;
        }
        if (field.type === 'text') {
            return `<label for="${id}">${label}</label>
        <input id="${id}" class="text_pole" type="text" data-provider-field="${escapeHtml(field.key)}" data-field-type="text" placeholder="${escapeHtml(field.placeholder || '')}" value="${escapeHtml(value || '')}" />`;
        }
        if (field.type === 'number') {
            return `<label for="${id}">${label}</label>
        <input id="${id}" class="text_pole" type="number" min="${field.min ?? 0}" max="${field.max ?? 0}" data-provider-field="${escapeHtml(field.key)}" data-field-type="number" value="${escapeHtml(String(value ?? ''))}" />`;
        }
        return `<label class="checkbox_label"><input id="${id}" type="checkbox" data-provider-field="${escapeHtml(field.key)}" data-field-type="checkbox"${value ? ' checked' : ''} />${label}</label>`;
    }

    function buildProviderSettingsPanelHtml(settings = getSettings(), uiMode = resolveUiMode()) {
        const definition = getProviderDefinition(normalizeProvider(settings.provider));
        const config = getProviderSettings(settings, definition.id);
        const parts = [];
        if (definition.secretKey) {
            const hasApiKey = hasConfiguredSecret(definition.secretKey);
            parts.push(`
        <label>${escapeHtml(i18n('API key'))}</label>
        <div class="flex-container alignitemscenter">
            <span class="text_muted">${escapeHtml(i18n(hasApiKey ? 'Configured' : 'Not configured'))}</span>
            <div class="menu_button menu_button_small manage-api-keys" data-key="${escapeHtml(definition.secretKey)}">${escapeHtml(i18n('Manage API key'))}</div>
        </div>`);
        }
        // 奶人版下仅展开自托管 SearXNG 必需的实例地址，隐藏其余引擎细粒度调参
        const visibleFields = uiMode === 'simple'
            ? definition.fields.filter(field => definition.id === 'searxng' && field.key === 'baseUrl')
            : definition.fields;
        for (const field of visibleFields) {
            parts.push(renderProviderField(field, config[field.key]));
        }
        return parts.join('\n');
    }

    function refreshProviderSettingsUi(root, settings = getSettings(), uiMode = resolveUiMode()) {
        root.find('#search_tools_provider').html(renderSearchProviderOptions(settings.provider));
        root.find('#search_tools_provider_settings').html(buildProviderSettingsPanelHtml(settings, uiMode));
    }

    // 渲染奶人版 3 档大白话预设卡片；仅选中高质量搜索（pro-key）时展露 1 个 API Key 配置按钮
    function renderSimplePresetsPanel(root, settings = getSettings()) {
        const cardsHost = root.find('#search_tools_simple_presets');
        const keyHost = root.find('#search_tools_simple_key_row');
        if (!cardsHost?.length) {
            return;
        }
        const activeId = matchSearchSimplePreset(settings);
        const cardsHtml = SEARCH_SIMPLE_PRESETS.map((preset) => {
            const active = preset.id === activeId;
            const badgeText = preset.badge ? preset.badge() : '';
            const badgeClass = preset.badgeTone === 'ok'
                ? 'luker-st-badge-ok'
                : (preset.badgeTone === 'warn' ? 'luker-st-badge-warn' : 'luker-st-badge-neutral');
            return `
<button type="button" class="luker-st-preset-card${active ? ' is-active' : ''}" data-search-preset="${escapeHtml(preset.id)}" aria-pressed="${active ? 'true' : 'false'}">
    <div class="luker-st-preset-head">
        <span class="luker-st-preset-title">${escapeHtml(preset.title())}</span>
        <span class="luker-st-preset-badges">
            ${active ? `<span class="luker-st-badge luker-st-badge-active">${escapeHtml(i18n('Active'))}</span>` : ''}
            ${badgeText ? `<span class="luker-st-badge ${badgeClass}">${escapeHtml(badgeText)}</span>` : ''}
        </span>
    </div>
    <div class="luker-st-preset-desc">${escapeHtml(preset.desc())}</div>
</button>`;
        }).join('\n');
        cardsHost.html(cardsHtml);

        if (keyHost?.length) {
            const activePreset = SEARCH_SIMPLE_PRESETS.find(item => item.id === activeId);
            if (activePreset?.secretKey) {
                const configured = hasConfiguredSecret(activePreset.secretKey);
                keyHost.html(`
<span class="text_muted">${escapeHtml(i18n(configured ? 'Configured' : 'Not configured'))}</span>
<div class="menu_button menu_button_small manage-api-keys" data-key="${escapeHtml(activePreset.secretKey)}">${escapeHtml(i18n('Configure search API key'))}</div>`);
                keyHost.toggle(true);
            } else {
                keyHost.html('');
                keyHost.toggle(false);
            }
        }
    }

    // 渲染实时状态检测条与一键修复按钮（奶人版仅在冲突/未填 Key/后处理阻塞/自定义配置时亮起）
    function renderDiagnosticsBar(root, settings = getSettings(), uiMode = resolveUiMode()) {
        const container = root.find('#search_tools_diagnostics');
        if (!container?.length) {
            return;
        }
        const isSimple = uiMode === 'simple';
        const activePresetId = isSimple ? matchSearchSimplePreset(settings) : '';

        if (!settings.enabled) {
            if (isSimple && activePresetId === '') {
                container.html(`
<div class="luker-st-diag luker-st-diag-info">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Currently using a custom Advanced Edition setup. Click any preset above to switch with one click.'))}</div>
</div>`);
                container.toggle(true);
                return;
            }
            container.html('');
            container.toggle(false);
            return;
        }

        const context = getContext();
        const runtime = readChatCompletionRuntime(context);
        const items = [];
        const normalizedMainApi = typeof runtime.mainApi === 'string' ? runtime.mainApi.trim().toLowerCase() : '';
        const nonChatCompletionApi = Boolean(normalizedMainApi) && normalizedMainApi !== 'openai';
        const functionCallingOff = !nonChatCompletionApi && runtime.functionCallingEnabled === false;
        const singlePostProcessing = !nonChatCompletionApi && String(runtime.promptPostProcessing || '').toLowerCase() === 'single';
        const nativeWebSearchConflict = !nonChatCompletionApi
            && runtime.nativeWebSearchEnabled === true
            && !GEMINI_CHAT_COMPLETION_SOURCES.has(runtime.chatCompletionSource.toLowerCase());

        if (nonChatCompletionApi) {
            items.push(`
<div class="luker-st-diag luker-st-diag-danger">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Current API is not Chat Completion — switch to Chat Completion API so the main model can call web search tools.'))}</div>
</div>`);
        }
        if (functionCallingOff) {
            items.push(`
<div class="luker-st-diag luker-st-diag-danger">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Function calling is disabled in Chat Completion settings — the main model cannot see or invoke web search tools until it is enabled.'))}</div>
    <div class="luker-st-diag-actions">
        <button type="button" id="search_tools_fix_function_calling" class="menu_button menu_button_small">${escapeHtml(i18n('Enable function calling'))}</button>
    </div>
</div>`);
        }
        if (singlePostProcessing) {
            items.push(`
<div class="luker-st-diag luker-st-diag-danger">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Prompt post-processing is set to "Single user message", which disables tool calling — switch it to None or Merge consecutive roles in API settings.'))}</div>
    <div class="luker-st-diag-actions">
        <button type="button" id="search_tools_locate_post_processing" class="menu_button menu_button_small">${escapeHtml(i18n('Open prompt post-processing setting'))}</button>
    </div>
</div>`);
        }
        if (nativeWebSearchConflict) {
            items.push(`
<div class="luker-st-diag luker-st-diag-warn">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Model built-in web search is also enabled — this may cause duplicate web searches and extra fees.'))}</div>
    <div class="luker-st-diag-actions">
        <button type="button" id="search_tools_fix_native_web_search" class="menu_button menu_button_small">${escapeHtml(i18n('Disable model built-in web search'))}</button>
    </div>
</div>`);
        }
        if (isSimple && activePresetId === 'pro-key' && !hasConfiguredSecret('api_key_tavily')) {
            items.push(`
<div class="luker-st-diag luker-st-diag-warn">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Search API key is not configured yet — click the button above to add it before searching.'))}</div>
</div>`);
        }
        if (isSimple && activePresetId === '') {
            items.push(`
<div class="luker-st-diag luker-st-diag-info">
    <div class="luker-st-diag-text">${escapeHtml(i18n('Currently using a custom Advanced Edition setup. Click any preset above to switch with one click.'))}</div>
</div>`);
        }

        if (items.length > 0) {
            container.html(items.join('\n'));
            container.toggle(true);
            return;
        }

        container.html('');
        container.toggle(false);
    }

    function renderSettingsBlock() {
        return `
<div id="${UI_BLOCK_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>${escapeHtml(i18n('Search Tools'))}</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div id="search_tools_simple_panel" class="luker-st-simple-panel" style="display: none;">
            <div id="search_tools_simple_presets" class="luker-st-preset-grid"></div>
            <div id="search_tools_simple_key_row" class="luker-st-simple-key-row" style="display: none;"></div>
        </div>
        <div class="search-tools-advanced-only">
            <label class="checkbox_label">
                <input id="search_tools_enabled" type="checkbox" />
                <span id="search_tools_enabled_label">${escapeHtml(i18n('Expose tools to main model'))}</span>
            </label>
        </div>
        <div id="search_tools_diagnostics" class="luker-st-diagnostics" style="display: none;"></div>
        <div id="search_tools_simple_footer" class="luker-st-simple-footer" style="display: none;">
            <span class="text_muted">${escapeHtml(i18n('Need self-hosted SearXNG, all 9 search engines, or pre-request lorebook research?'))}</span>
            <button type="button" id="search_tools_switch_advanced" class="menu_button menu_button_small">${escapeHtml(i18n('Switch to Advanced Edition'))}</button>
        </div>
        <div class="search-tools-advanced-only">
            <label id="search_tools_provider_label" for="search_tools_provider">${escapeHtml(i18n('Search provider'))}</label>
            <select id="search_tools_provider" class="text_pole"></select>
            <div id="search_tools_provider_settings"></div>
            <label class="checkbox_label">
                <input id="search_tools_pre_request_enabled" type="checkbox" />
                ${escapeHtml(i18n('Run pre-request search agent'))}
            </label>
            <label for="search_tools_default_max_results">${escapeHtml(i18n('Default max search results'))}</label>
            <input id="search_tools_default_max_results" class="text_pole" type="number" min="1" max="20" step="1" />
            <label for="search_tools_default_visit_max_chars">${escapeHtml(i18n('Default page excerpt max chars (0 = no truncation)'))}</label>
            <input id="search_tools_default_visit_max_chars" class="text_pole" type="number" min="0" max="50000" step="100" />
            <label for="search_tools_agent_api_preset_name">${escapeHtml(i18n('Agent API preset (Connection profile)'))}</label>
            <select id="search_tools_agent_api_preset_name" class="text_pole"></select>
            <label for="search_tools_agent_preset_name">${escapeHtml(i18n('Agent preset (params + prompt)'))}</label>
            <select id="search_tools_agent_preset_name" class="text_pole"></select>
            <div class="flex-container" style="margin-top: 6px;">
                <div class="menu_button menu_button_small" id="search_tools_view_builtin_preset">${escapeHtml(i18n('View built-in plugin-only'))}</div>
                <div class="menu_button menu_button_small" id="search_tools_derive_preset">${escapeHtml(i18n('Derive from an existing preset'))}</div>
            </div>
            <label class="checkbox_label">
                <input id="search_tools_include_world_info_with_preset" type="checkbox" />
                ${escapeHtml(i18n('Include world info'))}
            </label>
            <label for="search_tools_tool_call_retry_max">${escapeHtml(i18n('Tool call retry count'))}</label>
            <input id="search_tools_tool_call_retry_max" class="text_pole" type="number" min="0" step="1" />
            <label for="search_tools_lorebook_position">${escapeHtml(i18n('Injection position'))}</label>
            <select id="search_tools_lorebook_position" class="text_pole">
                <option value="${world_info_position.before}">${escapeHtml(i18n('Before Character Definitions'))}</option>
                <option value="${world_info_position.after}">${escapeHtml(i18n('After Character Definitions'))}</option>
                <option value="${world_info_position.ANTop}">${escapeHtml(i18n('Before Author\'s Note'))}</option>
                <option value="${world_info_position.ANBottom}">${escapeHtml(i18n('After Author\'s Note'))}</option>
                <option value="${world_info_position.EMTop}">${escapeHtml(i18n('Before Example Messages'))}</option>
                <option value="${world_info_position.EMBottom}">${escapeHtml(i18n('After Example Messages'))}</option>
                <option value="${world_info_position.atDepth}">${escapeHtml(i18n('At Chat Depth'))}</option>
            </select>
            <div id="search_tools_lorebook_depth_block" style="display:none">
                <label for="search_tools_lorebook_depth">${escapeHtml(i18n('Injection depth'))}</label>
                <input id="search_tools_lorebook_depth" class="text_pole" type="number" min="0" max="9999" step="1" />
            </div>
            <div id="search_tools_lorebook_role_block" style="display:none">
                <label for="search_tools_lorebook_role">${escapeHtml(i18n('Injection role'))}</label>
                <select id="search_tools_lorebook_role" class="text_pole">
                    <option value="${extension_prompt_roles.SYSTEM}">${escapeHtml(i18n('System'))}</option>
                    <option value="${extension_prompt_roles.USER}">${escapeHtml(i18n('User'))}</option>
                    <option value="${extension_prompt_roles.ASSISTANT}">${escapeHtml(i18n('Assistant'))}</option>
                </select>
            </div>
            <label for="search_tools_lorebook_entry_order">${escapeHtml(i18n('Injection order'))}</label>
            <input id="search_tools_lorebook_entry_order" class="text_pole" type="number" min="0" max="20000" step="1" />
            <label for="search_tools_agent_system_prompt">${escapeHtml(i18n('Agent system prompt'))}</label>
            <textarea id="search_tools_agent_system_prompt" class="text_pole" rows="12"></textarea>
            <div class="flex-container">
                <div id="search_tools_reset_agent_prompt" class="menu_button menu_button_small">${escapeHtml(i18n('Reset agent prompt'))}</div>
            </div>
            <div class="flex-container" style="margin-top: 8px;">
                <div id="search_tools_manage_entries" class="menu_button menu_button_small">${escapeHtml(i18n('Manage stored search entries'))}</div>
            </div>
            <hr />
            <label class="checkbox_label">
                <input id="search_tools_dock_auto_open" type="checkbox" />
                ${escapeHtml(i18n('Open automatically on run'))}
            </label>
            <label for="search_tools_dock_default_size">${escapeHtml(i18n('Run panel default size'))}</label>
            <select id="search_tools_dock_default_size" class="text_pole">
                <option value="small">${escapeHtml(i18n('Small window'))}</option>
                <option value="large">${escapeHtml(i18n('Large window'))}</option>
            </select>
            <div class="flex-container" style="margin-top: 8px;">
                <div id="search_tools_show_run_panel" class="menu_button menu_button_small">${escapeHtml(i18n('Show search run panel'))}</div>
            </div>
            <div id="${STATUS_ID}" class="wide100p text_muted" style="margin-top: 8px;"></div>
        </div>
    </div>
</div>`;
    }

    function ensureStyles() {
        if (jQuery(`#${STYLE_ID}`).length) {
            return;
        }

        jQuery('head').append(`
<style id="${STYLE_ID}">
#${UI_BLOCK_ID} .menu_button,
#${UI_BLOCK_ID} .menu_button_small {
    display: inline-flex;
    width: auto;
    min-width: max-content;
    white-space: nowrap;
    word-break: keep-all;
    writing-mode: horizontal-tb;
    text-orientation: mixed;
    align-items: center;
    justify-content: center;
}
#${UI_BLOCK_ID} .luker-st-diagnostics {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 6px 0 8px;
}
#${UI_BLOCK_ID} .luker-st-diag {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--SmartThemeBorderColor);
    font-size: 0.9em;
    line-height: 1.45;
}
#${UI_BLOCK_ID} .luker-st-diag-danger {
    border-color: var(--fullred, #d9534f);
    background: color-mix(in srgb, var(--fullred, #d9534f) 12%, transparent);
}
#${UI_BLOCK_ID} .luker-st-diag-warn {
    border-color: #d99b26;
    background: color-mix(in srgb, #d99b26 12%, transparent);
}
#${UI_BLOCK_ID} .luker-st-diag-info {
    border-color: var(--SmartThemeBorderColor);
    background: color-mix(in srgb, var(--SmartThemeBlurTintColor) 45%, transparent);
}
#${UI_BLOCK_ID} .luker-st-diag-ok {
    border-color: color-mix(in srgb, var(--SmartThemeQuoteColor, #4caf50) 45%, var(--SmartThemeBorderColor));
    background: color-mix(in srgb, var(--SmartThemeQuoteColor, #4caf50) 8%, transparent);
}
#${UI_BLOCK_ID} .luker-st-simple-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 6px;
}
#${UI_BLOCK_ID} .luker-st-preset-grid {
    display: flex;
    flex-direction: column;
    gap: 6px;
}
#${UI_BLOCK_ID} .luker-st-preset-card {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
    width: 100%;
    padding: 9px 11px;
    border-radius: 8px;
    border: 1px solid var(--SmartThemeBorderColor);
    background: color-mix(in srgb, var(--SmartThemeBlurTintColor) 50%, transparent);
    color: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color 140ms ease, background 140ms ease;
}
#${UI_BLOCK_ID} .luker-st-preset-card:hover {
    border-color: var(--SmartThemeQuoteColor);
}
#${UI_BLOCK_ID} .luker-st-preset-card.is-active {
    border-color: var(--SmartThemeQuoteColor);
    background: color-mix(in srgb, var(--SmartThemeQuoteColor) 14%, transparent);
    box-shadow: inset 3px 0 0 var(--SmartThemeQuoteColor);
}
#${UI_BLOCK_ID} .luker-st-preset-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}
#${UI_BLOCK_ID} .luker-st-preset-title {
    font-weight: 600;
    font-size: 0.96em;
}
#${UI_BLOCK_ID} .luker-st-preset-badges {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
}
#${UI_BLOCK_ID} .luker-st-badge {
    display: inline-block;
    padding: 1px 7px;
    border-radius: 10px;
    border: 1px solid var(--SmartThemeBorderColor);
    font-size: 0.76em;
    line-height: 1.45;
    white-space: nowrap;
}
#${UI_BLOCK_ID} .luker-st-badge-active {
    border-color: var(--SmartThemeQuoteColor);
    color: var(--SmartThemeQuoteColor);
    background: color-mix(in srgb, var(--SmartThemeQuoteColor) 14%, transparent);
    font-weight: 600;
}
#${UI_BLOCK_ID} .luker-st-badge-ok {
    border-color: color-mix(in srgb, #3ca374 55%, var(--SmartThemeBorderColor));
    color: #3ca374;
}
#${UI_BLOCK_ID} .luker-st-badge-warn {
    border-color: color-mix(in srgb, #d99b26 60%, var(--SmartThemeBorderColor));
    color: #d99b26;
}
#${UI_BLOCK_ID} .luker-st-badge-neutral {
    opacity: 0.75;
}
#${UI_BLOCK_ID} .luker-st-preset-desc {
    font-size: 0.85em;
    opacity: 0.82;
    line-height: 1.4;
}
#${UI_BLOCK_ID} .luker-st-simple-key-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px dashed var(--SmartThemeBorderColor);
}
#${UI_BLOCK_ID} .luker-st-diag-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
#${UI_BLOCK_ID} .luker-st-simple-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px dashed var(--SmartThemeBorderColor);
    font-size: 0.88em;
}
.luker-stm-entries .luker-stm-intro {
    margin-bottom: 8px;
    opacity: 0.75;
}
.luker-stm-entries .luker-stm-toolbar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--SmartThemeBorderColor);
    margin-bottom: 10px;
}
.luker-stm-entries .luker-stm-toolbar-spacer {
    flex: 1 1 auto;
}
.luker-stm-entries .luker-stm-count {
    opacity: 0.75;
}
.luker-stm-entries .luker-stm-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.luker-stm-entries .luker-stm-card {
    border: 1px solid var(--SmartThemeBorderColor);
    border-radius: 6px;
    padding: 8px 10px;
    background: color-mix(in srgb, var(--SmartThemeBlurTintColor) 50%, transparent);
}
.luker-stm-entries .luker-stm-card-head {
    display: flex;
    align-items: center;
    gap: 8px;
}
.luker-stm-entries .luker-stm-title {
    flex: 1 1 auto;
    font-weight: 600;
    overflow-wrap: anywhere;
}
.luker-stm-entries .luker-stm-actions {
    display: flex;
    gap: 6px;
}
.luker-stm-entries .luker-stm-keys {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 6px;
}
.luker-stm-entries .luker-stm-tag {
    display: inline-block;
    padding: 1px 8px;
    border-radius: 12px;
    border: 1px solid var(--SmartThemeBorderColor);
    color: var(--SmartThemeQuoteColor);
    background: color-mix(in srgb, var(--SmartThemeQuoteColor) 10%, transparent);
    font-size: 0.85em;
    line-height: 1.4;
    white-space: nowrap;
}
.luker-stm-entries .luker-stm-content {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px dashed var(--SmartThemeBorderColor);
    font-size: 0.9em;
    opacity: 0.85;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 8em;
    overflow-y: auto;
}
.luker-stm-entries .luker-stm-flag {
    display: inline-block;
    padding: 0 6px;
    margin-left: 6px;
    border-radius: 4px;
    border: 1px solid var(--SmartThemeQuoteColor);
    color: var(--SmartThemeQuoteColor);
    background: color-mix(in srgb, var(--SmartThemeQuoteColor) 15%, transparent);
    font-size: 0.72em;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    vertical-align: middle;
}
.luker-stm-entries .luker-stm-caution {
    color: var(--fullred);
}
.luker-stm-entries .luker-stm-empty {
    padding: 24px 0;
    text-align: center;
    opacity: 0.6;
}
</style>`);
    }

    function updateUiStatus(text) {
        const element = jQuery(`#${STATUS_ID}`);
        if (!element.length) {
            return;
        }
        element.text(String(text || ''));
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

    let unsubscribeDockPrefs = null;
    let uiModeUnsubscribes = [];
    let lastUiMode = null;
    let mountedSummaries = [];

    function teardownDockPrefsSubscription() {
        if (unsubscribeDockPrefs) {
            unsubscribeDockPrefs();
            unsubscribeDockPrefs = null;
        }
    }

    function teardownUiModeSubscriptions() {
        for (const unsub of uiModeUnsubscribes.splice(0)) {
            try {
                unsub?.();
            } catch {
                // 忽略清理异常
            }
        }
    }

    function teardownExternalRuntimeListeners() {
        for (const selector of ['#openai_function_calling', '#custom_prompt_post_processing', '#openai_enable_web_search']) {
            const el = jQuery(selector);
            if (el?.length) {
                el.off?.('.searchToolsDiag');
            }
        }
    }

    function bindExternalRuntimeListeners() {
        teardownExternalRuntimeListeners();
        const onExternalChange = () => {
            const liveRoot = jQuery(`#${UI_BLOCK_ID}`);
            if (!liveRoot.length) {
                teardownExternalRuntimeListeners();
                return;
            }
            renderDiagnosticsBar(liveRoot, getSettings());
            refreshSummaries();
        };
        const bindings = [
            ['#openai_function_calling', 'input.searchToolsDiag change.searchToolsDiag'],
            ['#custom_prompt_post_processing', 'change.searchToolsDiag'],
            ['#openai_enable_web_search', 'input.searchToolsDiag change.searchToolsDiag'],
        ];
        for (const [selector, eventName] of bindings) {
            const el = jQuery(selector);
            if (el?.length && typeof el.on === 'function') {
                el.off?.('.searchToolsDiag');
                el.on(eventName, onExternalChange);
            }
        }
    }

    function teardownSummaries() {
        for (const handle of mountedSummaries) {
            handle?.destroy?.();
        }
        mountedSummaries = [];
    }

    function refreshSummaries() {
        for (const handle of mountedSummaries) {
            handle?.refresh?.();
        }
    }

    // 同步当前界面模式：奶人版仅展示 3 档大白话预设卡片 + 按需告警；高级版展示完整双模式与 9 引擎参数
    function applyUiMode(root, settings = getSettings()) {
        if (!root?.length) {
            return;
        }
        const mode = resolveUiMode();
        const isSimple = mode === 'simple';
        lastUiMode = mode;

        root.find('.luker-bsum[data-bsum-id="search-tools-main"]').toggle(!isSimple);
        root.find('#search_tools_simple_panel').toggle(isSimple);
        root.find('#search_tools_simple_footer').toggle(isSimple);
        root.find('.search-tools-advanced-only').toggle(!isSimple);
        if (isSimple) {
            renderSimplePresetsPanel(root, settings);
        } else {
            refreshProviderSettingsUi(root, settings, mode);
            root.find('#search_tools_provider').val(String(settings.provider || 'ddg'));
        }
        renderDiagnosticsBar(root, settings, mode);
        refreshSummaries();
    }

    // 在不重建面板、不抢占输入焦点的前提下，实时同步外部运行时状态与界面模式
    function refreshRuntimeUi() {
        const root = jQuery(`#${UI_BLOCK_ID}`);
        if (!root.length) {
            return;
        }
        const settings = getSettings();
        const nextMode = resolveUiMode();
        if (nextMode !== lastUiMode) {
            applyUiMode(root, settings);
            return;
        }
        const enabledEl = root.find('#search_tools_enabled');
        if (enabledEl?.length && Boolean(enabledEl.prop('checked')) !== Boolean(settings.enabled)) {
            enabledEl.prop('checked', Boolean(settings.enabled));
        }
        const preReqEl = root.find('#search_tools_pre_request_enabled');
        if (preReqEl?.length && Boolean(preReqEl.prop('checked')) !== Boolean(settings.preRequestEnabled)) {
            preReqEl.prop('checked', Boolean(settings.preRequestEnabled));
        }
        if (nextMode === 'simple') {
            renderSimplePresetsPanel(root, settings);
        } else {
            const provEl = root.find('#search_tools_provider');
            const normalizedProv = String(settings.provider || 'ddg');
            if (provEl?.length && String(provEl.val() || '') !== normalizedProv) {
                refreshProviderSettingsUi(root, settings, nextMode);
                provEl.val(normalizedProv);
            }
        }
        renderDiagnosticsBar(root, settings, nextMode);
        refreshSummaries();
    }

    function triggerInputEvent(el, eventType = 'input') {
        if (!el?.length) return;
        if (typeof el.trigger === 'function') {
            el.trigger(eventType);
            return;
        }
        const raw = el[0];
        if (raw && typeof raw.dispatchEvent === 'function' && typeof Event === 'function') {
            raw.dispatchEvent(new Event(eventType, { bubbles: true }));
        }
    }

    function readSummaryState(rootEl) {
        const context = getContext();
        const settings = getSettings();
        const runtime = readChatCompletionRuntime(context);
        const uiMode = resolveUiMode(context);
        const cm = context?.extensionSettings?.connectionManager;
        const readCheckbox = (selector, fallback) => {
            const el = rootEl.querySelector(selector);
            return el ? Boolean(el.checked) : Boolean(fallback);
        };
        const readValue = (selector, fallback) => {
            const el = rootEl.querySelector(selector);
            return el ? String(el.value ?? '') : String(fallback ?? '');
        };
        const providerId = normalizeProvider(readValue('#search_tools_provider', settings.provider));
        const definition = getProviderDefinition(providerId);
        const hasApiKey = definition?.secretKey ? hasConfiguredSecret(definition.secretKey) : true;
        const baseUrlEl = rootEl.querySelector('#search_tools_field_baseUrl');
        const baseUrl = baseUrlEl
            ? String(baseUrlEl.value ?? '')
            : String(getProviderSettings(settings, 'searxng')?.baseUrl ?? '');

        return {
            enabled: readCheckbox('#search_tools_enabled', settings.enabled),
            preRequestEnabled: readCheckbox('#search_tools_pre_request_enabled', settings.preRequestEnabled),
            provider: providerId,
            hasApiKey,
            baseUrl,
            defaultMaxResults: readValue('#search_tools_default_max_results', settings.defaultMaxResults),
            defaultVisitMaxChars: readValue('#search_tools_default_visit_max_chars', settings.defaultVisitMaxChars),
            agentApiPresetName: readValue('#search_tools_agent_api_preset_name', settings.agentApiPresetName),
            agentPresetName: readValue('#search_tools_agent_preset_name', settings.agentPresetName),
            globalAuxiliaryProfile: String(cm?.auxiliaryProfile || '').trim(),
            globalAuxiliaryPreset: String(cm?.auxiliaryPreset || '').trim(),
            presets: getOpenAIPresetNames(getContext()),
            includeWorldInfoWithPreset: readCheckbox('#search_tools_include_world_info_with_preset', settings.includeWorldInfoWithPreset),
            toolCallRetryMax: readValue('#search_tools_tool_call_retry_max', settings.toolCallRetryMax),
            agentSystemPrompt: readValue('#search_tools_agent_system_prompt', settings.agentSystemPrompt),
            lorebookPosition: normalizeLorebookPosition(readValue('#search_tools_lorebook_position', settings.lorebookPosition)),
            lorebookDepth: readValue('#search_tools_lorebook_depth', settings.lorebookDepth),
            lorebookRole: normalizeLorebookRole(readValue('#search_tools_lorebook_role', settings.lorebookRole)),
            lorebookEntryOrder: readValue('#search_tools_lorebook_entry_order', settings.lorebookEntryOrder),
            uiMode,
            mainApi: runtime.mainApi,
            chatCompletionSource: runtime.chatCompletionSource,
            functionCallingEnabled: runtime.functionCallingEnabled,
            promptPostProcessing: runtime.promptPostProcessing,
            nativeWebSearchEnabled: runtime.nativeWebSearchEnabled,
            positions: world_info_position,
            roles: extension_prompt_roles,
            i18n,
        };
    }

    function mountSummaries(root) {
        const rootEl = root?.[0];
        if (typeof Element === 'undefined' || !(rootEl instanceof Element)) {
            teardownSummaries();
            return;
        }
        if (mountedSummaries.length === 2 && mountedSummaries.every((h) => h?.el && rootEl.contains(h.el))) {
            refreshSummaries();
            return;
        }
        teardownSummaries();
        const drawerContent = rootEl.querySelector('.inline-drawer-content');
        if (drawerContent) {
            mountedSummaries.push(mountBehaviorSummary({
                id: 'search-tools-main',
                root: rootEl,
                anchor: drawerContent,
                position: 'prepend',
                fields: MAIN_SUMMARY_FIELDS,
                ariaLabel: i18n('Search Tools main behavior summary'),
                readState: readSummaryState,
                build: buildSearchToolsMainSummary,
            }));
        }
        const lorebookLabel = rootEl.querySelector('label[for="search_tools_lorebook_position"]');
        if (lorebookLabel) {
            mountedSummaries.push(mountBehaviorSummary({
                id: 'search-tools-lorebook',
                root: rootEl,
                anchor: lorebookLabel,
                position: 'before',
                fields: LOREBOOK_SUMMARY_FIELDS,
                ariaLabel: i18n('Search Tools lorebook injection summary'),
                readState: readSummaryState,
                build: buildSearchToolsLorebookSummary,
            }));
        }
    }

    function syncDockPrefControls(root, prefs) {
        if (!root?.length) return;
        const p = prefs || getContext()?.runPanel?.getRunDockPrefs?.() || { autoOpen: true, defaultSize: 'small' };
        root.find('#search_tools_dock_auto_open').prop('checked', p.autoOpen !== false);
        root.find('#search_tools_dock_default_size').val(p.defaultSize === 'large' ? 'large' : 'small');
    }

    function bindSettingsUi() {
        const root = jQuery(`#${UI_BLOCK_ID}`);
        if (!root.length) {
            teardownDockPrefsSubscription();
            teardownUiModeSubscriptions();
            teardownExternalRuntimeListeners();
            return;
        }

        const context = getContext();
        const settings = getSettings();
        syncDockPrefControls(root);
        teardownDockPrefsSubscription();
        unsubscribeDockPrefs = context?.runPanel?.subscribeRunDockPrefs?.((next) => {
            const liveRoot = jQuery(`#${UI_BLOCK_ID}`);
            if (!liveRoot.length) {
                teardownDockPrefsSubscription();
                return;
            }
            syncDockPrefControls(liveRoot, next);
        }) || null;

        teardownUiModeSubscriptions();
        const onWorkbenchNotify = () => {
            const liveRoot = jQuery(`#${UI_BLOCK_ID}`);
            if (!liveRoot.length) {
                teardownUiModeSubscriptions();
                return;
            }
            refreshRuntimeUi();
        };
        if (typeof context?.workbench?.subscribe === 'function') {
            const unsub = context.workbench.subscribe(onWorkbenchNotify);
            if (typeof unsub === 'function') uiModeUnsubscribes.push(unsub);
        }
        if (typeof context?.workbench?.onUiModeChange === 'function') {
            const unsub = context.workbench.onUiModeChange(onWorkbenchNotify);
            if (typeof unsub === 'function') uiModeUnsubscribes.push(unsub);
        }

        root.find('#search_tools_agent_api_preset_name').html(getConnectionProfileOptions(settings.agentApiPresetName));
        const presetSelect = root.find('#search_tools_agent_preset_name');
        const presetSelectEl = presetSelect[0];
        const presetSelectBusy = isGroupedPresetSelectActive(presetSelectEl);
        if (!presetSelectBusy) {
            presetSelect.html(getOpenAIPresetOptions(context, settings.agentPresetName));
        }
        refreshProviderSettingsUi(root, settings);
        root.find('#search_tools_enabled').prop('checked', Boolean(settings.enabled));
        root.find('#search_tools_pre_request_enabled').prop('checked', Boolean(settings.preRequestEnabled));
        root.find('#search_tools_default_max_results').val(String(settings.defaultMaxResults));
        root.find('#search_tools_default_visit_max_chars').val(String(settings.defaultVisitMaxChars));
        root.find('#search_tools_agent_api_preset_name').val(String(settings.agentApiPresetName || ''));
        if (!presetSelectBusy) {
            presetSelect.val(String(settings.agentPresetName || ''));
            if (typeof HTMLSelectElement !== 'undefined' && presetSelectEl instanceof HTMLSelectElement) {
                enhanceGroupedPresetSelect(presetSelectEl, {
                    resolveModel: (val) => buildPluginGroupedPresetModel(getContext(), null, {
                        selectedName: val,
                        mode: 'root',
                        defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
                        missingLabel: i18n('(missing)'),
                        translate: i18n,
                    }),
                    translate: i18n,
                });
            }
        }
        root.find('#search_tools_include_world_info_with_preset').prop('checked', Boolean(settings.includeWorldInfoWithPreset));
        root.find('#search_tools_tool_call_retry_max').val(String(settings.toolCallRetryMax));
        root.find('#search_tools_lorebook_position').val(String(settings.lorebookPosition));
        root.find('#search_tools_lorebook_depth').val(String(settings.lorebookDepth));
        root.find('#search_tools_lorebook_role').val(String(settings.lorebookRole));
        root.find('#search_tools_lorebook_entry_order').val(String(settings.lorebookEntryOrder));
        updateLorebookPositionVisibility(root);
        root.find('#search_tools_agent_system_prompt').val(String(settings.agentSystemPrompt ?? ''));

        root.off('.searchTools');
        root.on('input.searchTools', '#search_tools_enabled', function () {
            settings.enabled = Boolean(jQuery(this).prop('checked'));
            void syncSharedLorebookForCurrentChat(getContext());
            saveSettingsDebounced();
            getContext()?.workbench?.notify?.();
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
        });
        root.on('input.searchTools', '#search_tools_pre_request_enabled', function () {
            settings.preRequestEnabled = Boolean(jQuery(this).prop('checked'));
            void syncSharedLorebookForCurrentChat(getContext());
            saveSettingsDebounced();
            getContext()?.workbench?.notify?.();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_provider', function () {
            settings.provider = normalizeProvider(jQuery(this).val());
            refreshProviderSettingsUi(root, settings);
            saveSettingsDebounced();
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
        });
        root.on('click.searchTools', '#search_tools_fix_function_calling', function () {
            const liveCtx = getContext();
            const chatSettings = liveCtx?.chatCompletionSettings;
            if (chatSettings && typeof chatSettings === 'object') {
                chatSettings.function_calling = true;
            }
            const fcEl = jQuery('#openai_function_calling');
            if (fcEl?.length) {
                fcEl.prop('checked', true);
                triggerInputEvent(fcEl, 'input');
            }
            saveSettingsDebounced();
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
            if (typeof toastr !== 'undefined') {
                toastr.success(i18n('Function calling enabled.'));
            }
        });
        root.on('click.searchTools', '#search_tools_locate_post_processing', function () {
            const target = typeof document !== 'undefined'
                ? document.getElementById('custom_prompt_post_processing')
                : null;
            if (target) {
                externalFieldFocuser.focus(target);
            }
        });
        root.on('click.searchTools', '#search_tools_fix_native_web_search', function () {
            const liveCtx = getContext();
            const chatSettings = liveCtx?.chatCompletionSettings;
            if (chatSettings && typeof chatSettings === 'object') {
                chatSettings.enable_web_search = false;
            }
            const webSearchEl = jQuery('#openai_enable_web_search');
            if (webSearchEl?.length) {
                webSearchEl.prop('checked', false);
                triggerInputEvent(webSearchEl, 'input');
            }
            saveSettingsDebounced();
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
            if (typeof toastr !== 'undefined') {
                toastr.success(i18n('Model built-in web search disabled.'));
            }
        });
        root.on('click.searchTools', '.luker-st-preset-card', function () {
            const presetId = String(jQuery(this).data('searchPreset') || '').trim();
            if (!presetId) return;
            const liveCtx = getContext();
            const applied = applySearchSimplePreset(presetId, liveCtx, {
                settings,
                saveSettingsDebounced,
            });
            if (!applied) return;
            root.find('#search_tools_enabled').prop('checked', Boolean(settings.enabled));
            root.find('#search_tools_pre_request_enabled').prop('checked', Boolean(settings.preRequestEnabled));
            root.find('#search_tools_provider').val(String(settings.provider || 'ddg'));
            void syncSharedLorebookForCurrentChat(liveCtx);
            renderSimplePresetsPanel(root, settings);
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
            if (typeof toastr !== 'undefined') {
                const msg = applied.autoEnabledFunctionCalling
                    ? i18nFormat('Applied search preset: ${0} (Function calling enabled automatically)', applied.preset.title())
                    : i18nFormat('Applied search preset: ${0}', applied.preset.title());
                toastr.success(msg);
            }
        });
        root.on('click.searchTools', '#search_tools_switch_advanced', function () {
            getContext()?.workbench?.setUiMode?.('advanced');
            applyUiMode(root, settings);
        });
        root.on('change.searchTools', '#search_tools_default_max_results', function () {
            settings.defaultMaxResults = clampInteger(jQuery(this).val(), 1, 20, DEFAULT_SETTINGS.defaultMaxResults);
            jQuery(this).val(String(settings.defaultMaxResults));
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_default_visit_max_chars', function () {
            settings.defaultVisitMaxChars = clampInteger(jQuery(this).val(), 0, 50000, DEFAULT_SETTINGS.defaultVisitMaxChars);
            jQuery(this).val(String(settings.defaultVisitMaxChars));
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools input.searchTools', '#search_tools_provider_settings [data-provider-field]', function () {
            const element = jQuery(this);
            const definition = getProviderDefinition(normalizeProvider(settings.provider));
            const field = definition.fields.find(candidate => candidate.key === String(element.data('provider-field')));
            if (!field) {
                return;
            }
            const type = String(element.data('field-type'));
            let value;
            if (type === 'select') {
                value = element.val();
            } else if (type === 'number') {
                value = element.val();
            } else if (type === 'checkbox') {
                value = Boolean(element.prop('checked'));
            } else {
                value = element.val();
            }
            const normalized = normalizeFieldValue(field, value);
            settings.providers[definition.id][field.key] = normalized;
            if (type === 'text') {
                element.val(normalized);
            }
            if (type === 'number') {
                element.val(String(normalized));
            }
            saveSettingsDebounced();
            renderDiagnosticsBar(root, settings);
            refreshSummaries();
        });
        root.on('click.searchTools', '#search_tools_view_builtin_preset', async () => {
            try {
                await openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                    deriveMode: 'jailbreak-only',
                    context: getContext(),
                    onCopied: (savedName) => {
                        settings.agentPresetName = savedName;
                        saveSettingsDebounced();
                        presetSelect.html(getOpenAIPresetOptions(getContext(), settings.agentPresetName));
                        presetSelect.val(settings.agentPresetName);
                        syncGroupedPresetSelect(presetSelect[0]);
                        refreshSummaries();
                    },
                });
            } catch (err) {
                if (typeof toastr !== 'undefined') toastr.error(String(err?.message || err));
            }
        });
        root.on('click.searchTools', '#search_tools_derive_preset', async () => {
            try {
                await openPresetDerivation('jailbreak-only', {
                    referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
                    workbench: getContext()?.workbench,
                });
            } catch (err) {
                if (typeof toastr !== 'undefined') toastr.error(String(err?.message || err));
            }
        });
        root.on('change.searchTools', '#search_tools_agent_api_preset_name', function () {
            settings.agentApiPresetName = normalizeWhitespace(jQuery(this).val());
            jQuery(this).val(settings.agentApiPresetName);
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_agent_preset_name', function () {
            settings.agentPresetName = normalizeWhitespace(jQuery(this).val());
            jQuery(this).val(settings.agentPresetName);
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('input.searchTools', '#search_tools_include_world_info_with_preset', function () {
            settings.includeWorldInfoWithPreset = Boolean(jQuery(this).prop('checked'));
            saveSettingsDebounced();
        });
        root.on('change.searchTools', '#search_tools_tool_call_retry_max', function () {
            settings.toolCallRetryMax = normalizeToolCallRetryMax(jQuery(this).val(), DEFAULT_SETTINGS.toolCallRetryMax);
            jQuery(this).val(String(settings.toolCallRetryMax));
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_lorebook_position', function () {
            settings.lorebookPosition = normalizeLorebookPosition(jQuery(this).val());
            jQuery(this).val(String(settings.lorebookPosition));
            updateLorebookPositionVisibility(root);
            void syncSharedLorebookForLoadedChat(getContext());
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_lorebook_depth', function () {
            settings.lorebookDepth = clampInteger(jQuery(this).val(), 0, 9999, DEFAULT_SETTINGS.lorebookDepth);
            jQuery(this).val(String(settings.lorebookDepth));
            void syncSharedLorebookForLoadedChat(getContext());
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_lorebook_role', function () {
            settings.lorebookRole = normalizeLorebookRole(jQuery(this).val());
            jQuery(this).val(String(settings.lorebookRole));
            void syncSharedLorebookForLoadedChat(getContext());
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools', '#search_tools_lorebook_entry_order', function () {
            settings.lorebookEntryOrder = clampInteger(jQuery(this).val(), 0, 20000, DEFAULT_SETTINGS.lorebookEntryOrder);
            jQuery(this).val(String(settings.lorebookEntryOrder));
            void syncSharedLorebookForLoadedChat(getContext());
            saveSettingsDebounced();
            refreshSummaries();
        });
        root.on('change.searchTools input.searchTools', '#search_tools_agent_system_prompt', function () {
            settings.agentSystemPrompt = String(jQuery(this).val() ?? '');
            saveSettingsDebounced();
        });
        let resetPromptBusy = false;
        root.on('click.searchTools', '#search_tools_reset_agent_prompt', async function () {
            if (resetPromptBusy) return;
            resetPromptBusy = true;
            try {
                const dialogHost = this?.closest?.('.wbench, .olens, .mlens, dialog') || document.body;
                const approved = await confirmDialog(dialogHost, {
                    title: i18n('Reset agent prompt'),
                    message: i18n('Reset agent prompt to default? This will overwrite the current agent system prompt.'),
                    okLabel: i18n('Reset agent prompt'),
                    cancelLabel: i18n('Cancel'),
                    danger: true,
                });
                if (!approved) {
                    return;
                }
                settings.agentSystemPrompt = DEFAULT_SETTINGS.agentSystemPrompt;
                root.find('#search_tools_agent_system_prompt').val(settings.agentSystemPrompt);
                saveSettingsDebounced();
                refreshSummaries();
                if (typeof toastr !== 'undefined') {
                    toastr.success(i18n('Reset agent prompt'));
                }
            } finally {
                resetPromptBusy = false;
            }
        });
        root.on('click.searchTools', '#search_tools_manage_entries', function () {
            void openManageEntriesDialog();
        });
        root.on('input.searchTools', '#search_tools_dock_auto_open', function () {
            getContext()?.runPanel?.setRunDockPrefs?.({ autoOpen: Boolean(jQuery(this).prop('checked')) });
        });
        root.on('change.searchTools', '#search_tools_dock_default_size', function () {
            const val = String(jQuery(this).val()) === 'large' ? 'large' : 'small';
            getContext()?.runPanel?.setRunDockPrefs?.({ defaultSize: val });
        });
        root.on('click.searchTools', '#search_tools_show_run_panel', function () {
            showRunPanel();
        });

        bindExternalRuntimeListeners();
        mountSummaries(root);
        applyUiMode(root, settings);
    }

    function ensureUi() {
        const host = jQuery('#extensions_settings2');
        if (!host.length) {
            return;
        }

        ensureStyles();

        if (!jQuery(`#${UI_BLOCK_ID}`).length) {
            host.append(renderSettingsBlock());
        }
        bindSettingsUi();
        void refreshUiStatusForCurrentChat();
    }

    function destroy() {
        teardownSummaries();
        teardownDockPrefsSubscription();
        teardownUiModeSubscriptions();
        teardownExternalRuntimeListeners();
        externalFieldFocuser.clear();
        const root = jQuery(`#${UI_BLOCK_ID}`);
        if (root.length) {
            destroyGroupedPresetSelect(root.find('#search_tools_agent_preset_name')[0]);
            root.off('.searchTools');
        }
    }

    return {
        bindSettingsUi,
        destroy,
        ensureUi,
        refreshRuntimeUi,
        refreshUiStatusForCurrentChat,
        updateUiStatus,
    };
}
