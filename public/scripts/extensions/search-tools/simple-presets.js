// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 搜索工具 · 奶人版声明式预制方案注册表（SEARCH_SIMPLE_PRESETS）
// ============================================================================
//
// 以后如需新增奶人版搜索预设，直接向 SEARCH_SIMPLE_PRESETS 追加对象即可，
// settings-ui.js 会自动渲染卡片并绑定点击套用与状态匹配。

import { i18n } from './i18n.js';
import { getSearchProviderDefinition } from './providers.js';

function normalizeProviderId(raw) {
    return getSearchProviderDefinition(raw)?.id || 'ddg';
}

function readSearchSettings(source) {
    if (!source || typeof source !== 'object') {
        return null;
    }
    if (source.extensionSettings && typeof source.extensionSettings === 'object') {
        return source.extensionSettings.search_tools || null;
    }
    return source;
}

function ensureSearchSettings(ctx, explicitSettings = null) {
    if (explicitSettings && typeof explicitSettings === 'object') {
        return explicitSettings;
    }
    if (ctx?.extensionSettings && typeof ctx.extensionSettings === 'object') {
        if (!ctx.extensionSettings.search_tools || typeof ctx.extensionSettings.search_tools !== 'object') {
            ctx.extensionSettings.search_tools = {};
        }
        return ctx.extensionSettings.search_tools;
    }
    return null;
}

function syncCheckboxById(id, checked) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(id);
    if (!el || el.type !== 'checkbox') return;
    const next = Boolean(checked);
    if (Boolean(el.checked) !== next) {
        el.checked = next;
        if (typeof Event === 'function') {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
}

function enableFunctionCallingIfNeeded(ctx) {
    const chatSettings = ctx?.chatCompletionSettings;
    const wasOff = Boolean(chatSettings && typeof chatSettings === 'object' && chatSettings.function_calling !== true);
    if (chatSettings && typeof chatSettings === 'object' && chatSettings.function_calling !== true) {
        chatSettings.function_calling = true;
    }
    syncCheckboxById('openai_function_calling', true);
    return wasOff;
}

/**
 * 奶人版搜索工具 3 档声明式预制方案。
 */
export const SEARCH_SIMPLE_PRESETS = Object.freeze([
    {
        id: 'off',
        provider: '',
        secretKey: '',
        autoEnableFunctionCalling: false,
        title: () => i18n('Web Search Off'),
        desc: () => i18n('Zero web requests and zero extra cost. Pure local chat.'),
        badge: () => i18n('Zero cost'),
        badgeTone: 'neutral',
        matches(settings) {
            return !settings?.enabled && !settings?.preRequestEnabled;
        },
        apply(settings) {
            settings.enabled = false;
            settings.preRequestEnabled = false;
        },
    },
    {
        id: 'free-auto',
        provider: 'ddg',
        secretKey: '',
        autoEnableFunctionCalling: true,
        title: () => i18n('Plug-and-play Free Search'),
        desc: () => i18n('No API key required. Automatically enables function calling so the AI can look up online info when needed.'),
        badge: () => i18n('Recommended'),
        badgeTone: 'ok',
        matches(settings) {
            return Boolean(settings?.enabled)
                && !settings?.preRequestEnabled
                && normalizeProviderId(settings?.provider) === 'ddg';
        },
        apply(settings) {
            settings.enabled = true;
            settings.preRequestEnabled = false;
            settings.provider = 'ddg';
        },
    },
    {
        id: 'pro-key',
        provider: 'tavily',
        secretKey: 'api_key_tavily',
        autoEnableFunctionCalling: true,
        title: () => i18n('High-Quality Search'),
        desc: () => i18n('Uses a dedicated search API for cleaner, more accurate results. Automatically enables function calling (requires an API key).'),
        badge: () => i18n('API key needed'),
        badgeTone: 'warn',
        matches(settings) {
            return Boolean(settings?.enabled)
                && !settings?.preRequestEnabled
                && normalizeProviderId(settings?.provider) === 'tavily';
        },
        apply(settings) {
            settings.enabled = true;
            settings.preRequestEnabled = false;
            settings.provider = 'tavily';
        },
    },
]);

/**
 * 匹配当前搜索设置对应的奶人版预制 ID；若处于高级版自定义组合则返回空字符串。
 * @param {object} settingsOrCtx `extension_settings.search_tools` 或宿主 `ctx`
 * @returns {string}
 */
export function matchSearchSimplePreset(settingsOrCtx) {
    const settings = readSearchSettings(settingsOrCtx);
    if (!settings) {
        return 'off';
    }
    for (const preset of SEARCH_SIMPLE_PRESETS) {
        if (preset.matches(settings)) {
            return preset.id;
        }
    }
    return '';
}

/**
 * 套用指定的奶人版搜索预制方案，按需自动开启函数调用并落盘通知工作台。
 * @param {string} presetId
 * @param {object} [ctx]
 * @param {{ settings?: object, saveSettingsDebounced?: Function }} [options]
 * @returns {{ preset: object, autoEnabledFunctionCalling: boolean } | null}
 */
export function applySearchSimplePreset(presetId, ctx = globalThis.Luker?.getContext?.(), options = {}) {
    const preset = SEARCH_SIMPLE_PRESETS.find(item => item.id === String(presetId || '').trim());
    if (!preset) {
        return null;
    }
    const settings = ensureSearchSettings(ctx, options.settings || null);
    if (!settings) {
        return null;
    }

    preset.apply(settings);

    let autoEnabledFunctionCalling = false;
    if (preset.autoEnableFunctionCalling) {
        autoEnabledFunctionCalling = enableFunctionCallingIfNeeded(ctx);
    }

    const saveFn = typeof options.saveSettingsDebounced === 'function'
        ? options.saveSettingsDebounced
        : ctx?.saveSettingsDebounced;
    saveFn?.();
    ctx?.workbench?.notify?.();

    return { preset, autoEnabledFunctionCalling };
}
