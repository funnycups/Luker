// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 奶人版工作台 · 声明式开箱预制方案包与四大模块快切注册表
// ============================================================================
//
// 纪律红线：本文件严禁直接 import extensions/*、extensions.js 或 script.js，
// 所有读写一律通过 Luker.getContext() 的 extensionSettings / chatCompletionSettings 与 DOM 同步完成。

import { i18n, i18nFormat } from './i18n.js';

const SD_FLAGS = [
    ['interactive_mode', 'sd_interactive_mode'],
    ['function_tool', 'sd_function_tool'],
];

const TAG_FILTER_CHANGED_EVENT = 'memory-lens:tagfilter';
const ORCH_CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';
const UI_NOISE_FILTER_BLACK = 'think, thinking, details, summary, !--, statusbar, Memory';

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

export function isSdActive(ext) {
    const sd = ext?.sd;
    if (!sd || typeof sd !== 'object') return false;
    return Boolean(
        sd.illustration?.enabled
        || sd.interactive_mode
        || sd.function_tool,
    );
}

/** 解除编排对记忆图的托管态：当编排关闭或切离含记忆的导演方案时，自动恢复记忆图 3 项自动开关，避免记忆停摆。 */
function releaseManagedMemoryIfNeeded(ext) {
    const mg = ext?.memory_graph;
    if (!mg || typeof mg !== 'object') return;
    if (mg.autoExtractionEnabled === false && mg.autoCompressionEnabled === false && mg.recallEnabled === false) {
        mg.autoExtractionEnabled = true;
        mg.autoCompressionEnabled = true;
        mg.recallEnabled = true;
    }
}

/** 若当前标签黑名单恰好是系统写入的状态栏默认黑名单（非用户手改），重置回 think-only，避免切离状态栏方案后残留错配。 */
function resetBuiltInStatusbarTagFilterIfExact(ext) {
    const raw = ext?.memory_lens?.tagFilter;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.presets) || !raw.presets.length) return;
    const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
    if (cur && String(cur.black || '').trim() === UI_NOISE_FILTER_BLACK && !String(cur.white || '').trim()) {
        applyTagFilterMode(ext, 'think-only');
    }
}

/** 若当前角色卡对记忆图设置了高级节奏覆写，通过扩展公开 API 同步更新，避免奶人版切换被角色覆写静默遮蔽。 */
function syncMemoryCharacterOverrideIfPresent(ctx, cadence) {
    try {
        const api = ctx?.getExtensionApi?.('memory-graph');
        if (typeof api?.getAdvancedScopeInfo !== 'function' || typeof api?.persistCharacterAdvancedOverride !== 'function') {
            return;
        }
        const info = api.getAdvancedScopeInfo(ctx);
        if (info?.hasOverride && info?.hasAvatar && info?.avatar) {
            const nextValues = { ...(info.values || {}), ...cadence };
            void Promise.resolve(api.persistCharacterAdvancedOverride(info.avatar, nextValues, ctx)).catch(() => {});
        }
    } catch { /* ignore */ }
}

function hasConfiguredSecret(ctx, key) {
    const val = ctx?.secrets?.state?.[key];
    if (Array.isArray(val)) return val.length > 0;
    return Boolean(val);
}

export function hasStatusbarTagFiltered(ext) {
    const raw = ext?.memory_lens?.tagFilter;
    if (!raw || raw.enabled === false || !Array.isArray(raw.presets) || !raw.presets.length) return false;
    const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
    const black = String(cur?.black || '').toLowerCase();
    return black.includes('statusbar') && black.includes('details');
}

/** 同步原生复选框（存在且状态不同时更新并派发 input/change，保证扩展抽屉与内存态一致）。 */
export function syncCheckboxEl(id, checked) {
    if (typeof document === 'undefined') return false;
    const box = document.getElementById(id);
    if (!box || box.type !== 'checkbox') return false;
    if (Boolean(box.checked) !== Boolean(checked)) {
        box.checked = Boolean(checked);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
}

/** 同步原生下拉框（存在且值不同时更新并派发 change）。 */
export function syncSelectEl(id, value) {
    if (typeof document === 'undefined') return false;
    const sel = document.getElementById(id);
    if (!sel || sel.tagName !== 'SELECT') return false;
    const next = String(value ?? '');
    if (sel.value !== next) {
        const hasOpt = [...sel.options].some(o => o.value === next);
        if (hasOpt) {
            sel.value = next;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
    return true;
}

function setAllSdEnabled(ext, enabled) {
    const sd = ensureObj(ext, 'sd');
    const illus = ensureObj(sd, 'illustration');
    illus.enabled = Boolean(enabled);
    illus.autoGenerate = Boolean(enabled);
    syncCheckboxEl('sd_illustration_enabled', Boolean(enabled));
    syncCheckboxEl('sd_illustration_auto_generate', Boolean(enabled));
    if (!enabled) {
        for (const [prop, domId] of SD_FLAGS) {
            sd[prop] = false;
            syncCheckboxEl(domId, false);
        }
    }
}

export function applyTagFilterMode(ext, mode = 'think-only') {
    const lens = ensureObj(ext, 'memory_lens');
    const raw = lens.tagFilter;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.presets) || raw.presets.length === 0) {
        lens.tagFilter = {
            enabled: mode !== 'off',
            active: 'default',
            presets: [{
                id: 'default',
                name: i18n('Default'),
                black: mode === 'think-and-ui' ? UI_NOISE_FILTER_BLACK : 'think, thinking',
                white: '',
            }],
            mirrorPrompt: true,
        };
    } else if (mode === 'off') {
        raw.enabled = false;
    } else {
        raw.enabled = true;
        const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
        if (cur) {
            cur.black = mode === 'think-and-ui' ? UI_NOISE_FILTER_BLACK : 'think, thinking';
            cur.white = '';
        }
        if (raw.mirrorPrompt === undefined) raw.mirrorPrompt = true;
    }
    try {
        globalThis.dispatchEvent?.(new CustomEvent(TAG_FILTER_CHANGED_EVENT));
    } catch { /* ignore in non-browser envs */ }
}

function setFunctionCallingInCtx(ctx, enabled) {
    const next = Boolean(enabled);
    if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
        ctx.chatCompletionSettings.function_calling = next;
    }
    syncCheckboxEl('openai_function_calling', next);
}

/** 统一持久化并通知宿主与工作台注册表刷新。 */
export function persistAndNotify(ctx, registry = null, { emitOrchChanged = false } = {}) {
    ctx?.saveSettingsDebounced?.();
    try {
        if (ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
            ctx.eventSource.emit?.(ctx.eventTypes.SETTINGS_UPDATED);
        }
        if (emitOrchChanged && ctx?.eventSource) {
            ctx.eventSource.emit?.(ORCH_CONFIG_CHANGED_EVENT);
        }
    } catch (err) {
        console.warn('[workbench] failed to emit settings update event:', err);
    }
    registry?.notify?.();
}

// ---------------------------------------------------------------------------
// 1. 记忆图奶人版快捷档位（关闭 / 省流 / 均衡 / 精细）
// ---------------------------------------------------------------------------

export function listMemoryQuickTiers() {
    return [
        { value: 'off', label: i18n('Off (Simple)') },
        { value: 'light', label: i18n('Thrifty') },
        { value: 'balanced', label: i18n('Balanced') },
        { value: 'fine', label: i18n('Fine') },
    ];
}

export function matchMemoryQuickTier(ctx) {
    const mg = ctx?.extensionSettings?.memory_graph;
    if (!mg?.enabled) return 'off';
    if (mg.autoExtractionEnabled === false && mg.autoCompressionEnabled === false && mg.recallEnabled === false) {
        return 'managed';
    }
    const updateEvery = Math.max(1, Math.floor(Number(mg.updateEvery) || 2));
    const batch = Math.max(1, Math.floor(Number(mg.extractBatchTurns) || 2));
    const excludeRaw = Number(mg.extractExcludeRecentTurns);
    const exclude = Math.max(0, Math.floor(Number.isFinite(excludeRaw) ? excludeRaw : 0));
    const visMissing = mg.llmVisibleRecentMessages === '' || mg.llmVisibleRecentMessages === null || mg.llmVisibleRecentMessages === undefined;
    const visRaw = visMissing ? 5 : Number(mg.llmVisibleRecentMessages);
    const visible = Math.max(0, Math.floor(Number.isFinite(visRaw) ? visRaw : 5));
    if (updateEvery === 3 && batch === 3 && exclude === 0 && visible === 0) return 'light';
    if (updateEvery === 2 && batch === 2 && exclude === 0 && visible === 5) return 'balanced';
    if (updateEvery === 1 && batch === 1 && exclude === 0 && visible === 5) return 'fine';
    return 'custom';
}

export function applyMemoryQuickTier(tierId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const mg = ensureObj(ext, 'memory_graph');
    if (tierId === 'off') {
        mg.enabled = false;
        releaseManagedMemoryIfNeeded(ext);
        syncCheckboxEl('memory_graph_drawer_enabled', false);
        persistAndNotify(ctx, registry);
        return true;
    }
    const cadenceMap = {
        light: { updateEvery: 3, extractBatchTurns: 3, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 0 },
        balanced: { updateEvery: 2, extractBatchTurns: 2, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 },
        fine: { updateEvery: 1, extractBatchTurns: 1, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 },
    };
    const cadence = cadenceMap[tierId];
    if (!cadence) return false;
    mg.enabled = true;
    mg.autoExtractionEnabled = true;
    mg.autoCompressionEnabled = true;
    mg.recallEnabled = true;
    Object.assign(mg, cadence);
    if (!ext.memory_lens?.tagFilter) {
        applyTagFilterMode(ext, 'think-only');
    }
    syncMemoryCharacterOverrideIfPresent(ctx, cadence);
    syncCheckboxEl('memory_graph_drawer_enabled', true);
    persistAndNotify(ctx, registry);
    return true;
}

// ---------------------------------------------------------------------------
// 2. 联网搜索奶人版 3 档快选（与 search-tools/simple-presets.js 100% 对齐）
// ---------------------------------------------------------------------------

export function listSearchSimplePresets() {
    return [
        { value: 'off', label: i18n('Off (Simple)') },
        { value: 'free-auto', label: i18n('Free search') },
        { value: 'pro-key', label: i18n('Pro search (Key)') },
    ];
}

export function matchSearchSimplePreset(searchSettings) {
    if (!searchSettings?.enabled && !searchSettings?.preRequestEnabled) return 'off';
    const provider = String(searchSettings.provider || 'ddg').trim().toLowerCase() || 'ddg';
    if (searchSettings.enabled && !searchSettings.preRequestEnabled && provider === 'ddg') return 'free-auto';
    if (searchSettings.enabled && !searchSettings.preRequestEnabled && provider === 'tavily') return 'pro-key';
    return 'custom';
}

/** 按 3 档预设切换联网搜索，并自动联动函数调用开关。 */
export function applySearchSimplePreset(presetId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const st = ensureObj(ext, 'search_tools');
    if (presetId === 'off') {
        st.enabled = false;
        st.preRequestEnabled = false;
        syncCheckboxEl('search_tools_enabled', false);
        syncCheckboxEl('search_tools_pre_request_enabled', false);
    } else if (presetId === 'free-auto') {
        st.enabled = true;
        st.preRequestEnabled = false;
        st.provider = 'ddg';
        syncCheckboxEl('search_tools_enabled', true);
        syncCheckboxEl('search_tools_pre_request_enabled', false);
        syncSelectEl('search_tools_provider', 'ddg');
        setFunctionCallingInCtx(ctx, true);
    } else if (presetId === 'pro-key') {
        st.enabled = true;
        st.preRequestEnabled = false;
        st.provider = 'tavily';
        syncCheckboxEl('search_tools_enabled', true);
        syncCheckboxEl('search_tools_pre_request_enabled', false);
        syncSelectEl('search_tools_provider', 'tavily');
        setFunctionCallingInCtx(ctx, true);
    } else {
        return false;
    }
    persistAndNotify(ctx, registry);
    return true;
}

// ---------------------------------------------------------------------------
// 3. 画图画室奶人版 3 档快选（与 stable-diffusion/lens/simple-presets.js 100% 对齐）
// ---------------------------------------------------------------------------

export function listSdQuickTiers() {
    return [
        { value: 'off', label: i18n('Off (Simple)') },
        { value: 'manual-studio', label: i18n('Manual draw') },
        { value: 'auto-illustrate', label: i18n('Auto illustrate') },
    ];
}

export function matchSdQuickTier(ctx) {
    const ext = ctx?.extensionSettings || {};
    if (!isSdActive(ext)) return 'off';
    if (ext.sd?.illustration?.enabled) return 'auto-illustrate';
    return 'manual-studio';
}

export function applySdQuickTier(tierId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const sd = ensureObj(ext, 'sd');
    const illus = ensureObj(sd, 'illustration');
    if (tierId === 'off') {
        setAllSdEnabled(ext, false);
    } else if (tierId === 'manual-studio') {
        illus.enabled = false;
        illus.autoGenerate = false;
        sd.interactive_mode = false;
        sd.function_tool = true;
        syncCheckboxEl('sd_illustration_enabled', false);
        syncCheckboxEl('sd_illustration_auto_generate', false);
        syncCheckboxEl('sd_interactive_mode', false);
        syncCheckboxEl('sd_function_tool', true);
        setFunctionCallingInCtx(ctx, true);
    } else if (tierId === 'auto-illustrate') {
        illus.enabled = true;
        illus.autoGenerate = true;
        sd.interactive_mode = false;
        sd.function_tool = false;
        syncCheckboxEl('sd_illustration_enabled', true);
        syncCheckboxEl('sd_illustration_auto_generate', true);
        syncCheckboxEl('sd_interactive_mode', false);
        syncCheckboxEl('sd_function_tool', false);
    } else {
        return false;
    }
    persistAndNotify(ctx, registry);
    return true;
}

// ---------------------------------------------------------------------------
// 4. 编排增强奶人版 4 档快选（与 orchestrator/lens/simple-presets.js 100% 对齐）
// ---------------------------------------------------------------------------

export function listOrchQuickTiers() {
    return [
        { value: 'off', label: i18n('Off (Simple)') },
        { value: 'light-guide', label: i18n('Light guide') },
        { value: 'director-standard', label: i18n('Director mode') },
        { value: 'director-memory', label: i18n('Memory director') },
    ];
}

export function matchOrchQuickTier(ctx) {
    const ext = ctx?.extensionSettings || {};
    const orch = ext.orchestrator;
    if (!orch?.enabled) return 'off';
    const mode = String(orch.executionMode || 'loop').trim().toLowerCase();
    const dirId = String(orch.activePresetIds?.director || '').trim();
    if (mode === 'loop') return 'light-guide';
    if (mode === 'director' && Boolean(ext.memory_graph?.enabled) && (dirId === 'default-full' || !dirId)) {
        return 'director-memory';
    }
    if (mode === 'director' && (dirId === 'default' || (!dirId && !ext.memory_graph?.enabled))) {
        return 'director-standard';
    }
    return 'custom';
}

export function applyOrchQuickTier(tierId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return false;
    const ext = ctx.extensionSettings;
    const orch = ensureObj(ext, 'orchestrator');
    if (tierId === 'off') {
        orch.enabled = false;
        releaseManagedMemoryIfNeeded(ext);
        syncCheckboxEl('orchestrator_drawer_enabled', false);
        persistAndNotify(ctx, registry, { emitOrchChanged: true });
        return true;
    }
    if (tierId === 'light-guide') {
        orch.enabled = true;
        orch.executionMode = 'loop';
        orch.singleAgentModeEnabled = false;
        const activeIds = ensureObj(orch, 'activePresetIds');
        if (!String(activeIds.loop || '').trim() || orch.presetLibraries?.loop?.default) {
            activeIds.loop = 'default';
        }
        releaseManagedMemoryIfNeeded(ext);
        syncCheckboxEl('orchestrator_drawer_enabled', true);
    } else if (tierId === 'director-standard') {
        ctx.getExtensionApi?.('orchestrator')?.ensureFactoryPreset?.(orch, 'director', 'default');
        orch.enabled = true;
        orch.executionMode = 'director';
        orch.singleAgentModeEnabled = false;
        ensureObj(orch, 'activePresetIds').director = 'default';
        releaseManagedMemoryIfNeeded(ext);
        syncCheckboxEl('orchestrator_drawer_enabled', true);
    } else if (tierId === 'director-memory') {
        ctx.getExtensionApi?.('orchestrator')?.ensureFactoryPreset?.(orch, 'director', 'default-full');
        orch.enabled = true;
        orch.executionMode = 'director';
        orch.singleAgentModeEnabled = false;
        ensureObj(orch, 'activePresetIds').director = 'default-full';
        syncCheckboxEl('orchestrator_drawer_enabled', true);
        const mg = ensureObj(ext, 'memory_graph');
        mg.enabled = true;
        mg.autoExtractionEnabled = false;
        mg.autoCompressionEnabled = false;
        mg.recallEnabled = false;
        mg.llmVisibleRecentMessages = 5;
        syncCheckboxEl('memory_graph_drawer_enabled', true);
    } else {
        return false;
    }
    persistAndNotify(ctx, registry, { emitOrchChanged: true });
    return true;
}

// ---------------------------------------------------------------------------
// 5. 4 大模块实时大白话预设识别（供奶人版首页每张功能卡实时展示状态）
// ---------------------------------------------------------------------------

function matchMemoryGenreLabel(schema) {
    if (!Array.isArray(schema) || schema.length === 0) return i18n('General story');
    const ids = new Set(schema.map(s => String(s?.id || '').trim()).filter(Boolean));
    const eq = (expected) => expected.length === ids.size && expected.every(id => ids.has(id));
    if (eq(['event', 'character_sheet', 'location_state', 'thread'])) return i18n('General story');
    if (eq(['event', 'character_sheet', 'thread'])) return i18n('Streamlined');
    if (eq(['event', 'character_sheet', 'relationship', 'moment', 'location_state'])) return i18n('Romance & daily');
    if (eq(['event', 'character_sheet', 'location_state', 'quest', 'item', 'faction'])) return i18n('Fantasy adventure');
    if (eq(['event', 'character_sheet', 'location_state', 'clue', 'question'])) return i18n('Mystery');
    if (eq(['event', 'character_sheet', 'status', 'todo', 'belonging', 'location_state'])) return i18n('Life simulation');
    return i18n('Custom structure');
}

function matchMemoryStrengthLabel(mg) {
    const tier = matchMemoryQuickTier({ extensionSettings: { memory_graph: mg } });
    if (tier === 'light') return i18n('Light & thrifty');
    if (tier === 'balanced') return i18n('Balanced (Recommended)');
    if (tier === 'fine') return i18n('Fine tracking');
    if (tier === 'managed') return i18n('Managed by Orchestration');
    return i18n('Custom cadence');
}

/** 读取 4 大常用功能当前生效的大白话预设标签，供奶人版首页卡片实时展示。 */
export function describeModuleSimplePresets(ctx) {
    const ext = ctx?.extensionSettings || {};
    const mg = ext.memory_graph || {};
    const st = ext.search_tools || {};

    // 1. 记忆图
    let memory;
    const memTier = matchMemoryQuickTier(ctx);
    if (!mg.enabled) {
        memory = { enabled: false, presetId: 'off', tierId: 'off', statusText: i18n('Not enabled') };
    } else {
        const genre = matchMemoryGenreLabel(mg.nodeTypeSchema);
        const detail = matchMemoryStrengthLabel(mg);
        memory = {
            enabled: true,
            presetId: memTier === 'managed' ? 'managed' : 'active',
            tierId: memTier,
            genreLabel: genre,
            statusText: i18nFormat('${0} · ${1}', genre, detail),
        };
    }

    // 2. 联网搜索
    const searchPresetId = matchSearchSimplePreset(st);
    const searchLabelMap = {
        'free-auto': i18n('Ready-to-use free search'),
        'pro-key': i18n('High-quality search (API key)'),
        custom: i18n('Custom advanced search'),
    };
    const search_tools = {
        enabled: Boolean(st.enabled || st.preRequestEnabled),
        presetId: searchPresetId,
        tierId: searchPresetId,
        hasTavilyKey: hasConfiguredSecret(ctx, 'api_key_tavily'),
        statusText: searchPresetId === 'off'
            ? i18n('Not enabled')
            : (searchLabelMap[searchPresetId] || i18n('Custom advanced search')),
    };

    // 3. 画图画室
    const sdTier = matchSdQuickTier(ctx);
    const sdInfo = sdTier === 'off'
        ? { enabled: false, presetId: 'off', tierId: 'off', statusText: i18n('Not enabled') }
        : sdTier === 'auto-illustrate'
            ? { enabled: true, presetId: 'auto-illustrate', tierId: 'auto-illustrate', statusText: i18n('Auto-illustrate story') }
            : { enabled: true, presetId: 'manual-studio', tierId: 'manual-studio', statusText: i18n('Manual studio anytime') };

    // 4. 编排增强
    const orchTier = matchOrchQuickTier(ctx);
    const orchLabelMap = {
        'light-guide': i18n('Light Story Guide'),
        'director-standard': i18n('Standard Director Stage'),
        'director-memory': i18n('Auto Memory Director'),
        custom: i18n('Custom advanced orchestration'),
    };
    const orchInfo = orchTier === 'off'
        ? { enabled: false, presetId: 'off', tierId: 'off', statusText: i18n('Not enabled') }
        : { enabled: true, presetId: orchTier, tierId: orchTier, statusText: orchLabelMap[orchTier] || i18n('Custom advanced orchestration') };

    return { memory, search_tools, sd: sdInfo, orch: orchInfo };
}

/**
 * 奶人版开箱预制方案包注册数组（6 套正交互斥黄金场景，大白话一眼懂）。
 */
export const SIMPLE_PRESET_BUNDLES = Object.freeze([
    {
        id: 'pure-chat',
        expect: { memory: 'off', search: 'off', sd: 'off', orch: 'off' },
        onModules: [],
        title: () => i18n('Pure Chat'),
        desc: () => i18n('Chat only with zero background calls — fastest replies and zero extra token cost.'),
        badge: () => i18n('Zero extra cost'),
        badgeTone: 'neutral',
        tone: 'preset',
        tags: () => [i18n('No background calls'), i18n('Original experience')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            return !ext.memory_graph?.enabled
                && !ext.search_tools?.enabled
                && !ext.search_tools?.preRequestEnabled
                && !ext.orchestrator?.enabled
                && !isSdActive(ext);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            ensureObj(ext, 'memory_graph').enabled = false;
            releaseManagedMemoryIfNeeded(ext);
            resetBuiltInStatusbarTagFilterIfExact(ext);
            syncCheckboxEl('memory_graph_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);
            syncCheckboxEl('search_tools_pre_request_enabled', false);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            setAllSdEnabled(ext, false);
        },
    },
    {
        id: 'long-story-memory',
        expect: { memory: 'on', filter: 'plain', search: 'off', sd: 'off', orch: 'off' },
        onModules: ['memory'],
        title: () => i18n('Long Story Memory'),
        desc: () => i18n('Automatically tracks characters, events, and plot threads so long chats never lose memory.'),
        badge: () => i18n('Recommended'),
        badgeTone: 'ok',
        tone: 'memory',
        tags: () => [i18n('Auto memory'), i18n('Strips thinking')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            const mg = ext.memory_graph;
            return Boolean(mg?.enabled)
                && mg.autoExtractionEnabled !== false
                && mg.autoCompressionEnabled !== false
                && mg.recallEnabled !== false
                && !ext.orchestrator?.enabled
                && !ext.search_tools?.enabled
                && !ext.search_tools?.preRequestEnabled
                && !isSdActive(ext)
                && !hasStatusbarTagFiltered(ext);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = true;
            mg.autoCompressionEnabled = true;
            mg.recallEnabled = true;
            mg.updateEvery = 2;
            mg.extractBatchTurns = 2;
            mg.extractExcludeRecentTurns = 0;
            mg.llmVisibleRecentMessages = 5;
            if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) {
                delete mg.nodeTypeSchema;
            }
            applyTagFilterMode(ext, 'think-only');
            syncMemoryCharacterOverrideIfPresent(ctx, { updateEvery: 2, extractBatchTurns: 2, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 });
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);
            syncCheckboxEl('search_tools_pre_request_enabled', false);

            setAllSdEnabled(ext, false);
        },
    },
    {
        id: 'statusbar-clean-memory',
        expect: { memory: 'on', filter: 'statusbar', search: 'off', sd: 'off', orch: 'off' },
        onModules: ['memory'],
        title: () => i18n('Status-Bar Card Setup'),
        desc: () => i18n('Fine memory tracking plus automatic cleanup of status bars, folds, and HTML comments.'),
        badge: () => i18n('Card favorite'),
        badgeTone: 'ok',
        tone: 'memory',
        tags: () => [i18n('Fine memory'), i18n('Filters status bars')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            const mg = ext.memory_graph;
            return Boolean(mg?.enabled)
                && mg.autoExtractionEnabled !== false
                && mg.autoCompressionEnabled !== false
                && mg.recallEnabled !== false
                && !ext.orchestrator?.enabled
                && !ext.search_tools?.enabled
                && !ext.search_tools?.preRequestEnabled
                && !isSdActive(ext)
                && hasStatusbarTagFiltered(ext);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = true;
            mg.autoCompressionEnabled = true;
            mg.recallEnabled = true;
            mg.updateEvery = 1;
            mg.extractBatchTurns = 1;
            mg.extractExcludeRecentTurns = 0;
            mg.llmVisibleRecentMessages = 5;
            if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) {
                delete mg.nodeTypeSchema;
            }
            applyTagFilterMode(ext, 'think-and-ui');
            syncMemoryCharacterOverrideIfPresent(ctx, { updateEvery: 1, extractBatchTurns: 1, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 });
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);
            syncCheckboxEl('search_tools_pre_request_enabled', false);

            setAllSdEnabled(ext, false);
        },
    },
    {
        id: 'web-research',
        expect: { memory: 'off', search: 'free-auto', sd: 'off', orch: 'off', fc: true },
        onModules: ['search_tools'],
        title: () => i18n('Web Research'),
        desc: () => i18n('Looks up real-world facts and news online automatically with zero API key setup.'),
        badge: () => i18n('Light cost'),
        badgeTone: 'ok',
        tone: 'other',
        tags: () => [i18n('Default zero-config engine'), i18n('On-demand search')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            return Boolean(ext.search_tools?.enabled)
                && !ext.search_tools?.preRequestEnabled
                && Boolean(ctx?.chatCompletionSettings?.function_calling)
                && !ext.orchestrator?.enabled
                && !ext.memory_graph?.enabled
                && !isSdActive(ext);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const st = ensureObj(ext, 'search_tools');
            st.enabled = true;
            st.preRequestEnabled = false;
            st.provider = 'ddg';
            syncCheckboxEl('search_tools_enabled', true);
            syncCheckboxEl('search_tools_pre_request_enabled', false);
            syncSelectEl('search_tools_provider', 'ddg');
            setFunctionCallingInCtx(ctx, true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            ensureObj(ext, 'memory_graph').enabled = false;
            releaseManagedMemoryIfNeeded(ext);
            resetBuiltInStatusbarTagFilterIfExact(ext);
            syncCheckboxEl('memory_graph_drawer_enabled', false);

            setAllSdEnabled(ext, false);
        },
    },
    {
        id: 'illustrated-story',
        expect: { memory: 'on', search: 'off', sd: 'manual-studio', orch: 'off' },
        onModules: ['memory', 'sd'],
        title: () => i18n('Illustrated Story'),
        desc: () => i18n('Pairs auto story memory with on-demand Drawing Studio tools to illustrate key scenes anytime.'),
        badge: () => i18n('Visual immersive'),
        badgeTone: 'ok',
        tone: 'sd',
        tags: () => [i18n('Auto memory'), i18n('On-demand studio')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            const mg = ext.memory_graph;
            return Boolean(mg?.enabled)
                && mg.autoExtractionEnabled !== false
                && mg.autoCompressionEnabled !== false
                && mg.recallEnabled !== false
                && isSdActive(ext)
                && !ext.orchestrator?.enabled
                && !ext.search_tools?.enabled
                && !ext.search_tools?.preRequestEnabled;
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = true;
            mg.autoCompressionEnabled = true;
            mg.recallEnabled = true;
            mg.updateEvery = 2;
            mg.extractBatchTurns = 2;
            mg.extractExcludeRecentTurns = 0;
            mg.llmVisibleRecentMessages = 5;
            if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) {
                delete mg.nodeTypeSchema;
            }
            applyTagFilterMode(ext, 'think-only');
            syncMemoryCharacterOverrideIfPresent(ctx, { updateEvery: 2, extractBatchTurns: 2, extractExcludeRecentTurns: 0, llmVisibleRecentMessages: 5 });
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            const sd = ensureObj(ext, 'sd');
            const illus = ensureObj(sd, 'illustration');
            illus.enabled = false;
            illus.autoGenerate = false;
            sd.interactive_mode = false;
            sd.function_tool = true;
            syncCheckboxEl('sd_illustration_enabled', false);
            syncCheckboxEl('sd_illustration_auto_generate', false);
            syncCheckboxEl('sd_interactive_mode', false);
            syncCheckboxEl('sd_function_tool', true);
            setFunctionCallingInCtx(ctx, true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);
            syncCheckboxEl('search_tools_pre_request_enabled', false);
        },
    },
    {
        id: 'all-in-director',
        expect: { memory: 'managed', search: 'on', sd: 'off', orch: 'director-memory' },
        onModules: ['memory', 'search_tools', 'orch'],
        title: () => i18n('Full Auto Story Boost'),
        desc: () => i18n('Director team plans scenes ahead with Memory Graph and Web Search while preventing duplicate runs.'),
        badge: () => i18n('High boost'),
        badgeTone: 'warn',
        tone: 'orch',
        tags: () => [i18n('Director mode'), i18n('Memory + Search')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            const mg = ext.memory_graph;
            const orch = ext.orchestrator;
            return Boolean(orch?.enabled)
                && String(orch.executionMode || '').toLowerCase() === 'director'
                && String(orch.activePresetIds?.director || '') === 'default-full'
                && Boolean(mg?.enabled)
                && mg.autoExtractionEnabled === false
                && mg.autoCompressionEnabled === false
                && mg.recallEnabled === false
                && Boolean(ext.search_tools?.enabled)
                && !ext.search_tools?.preRequestEnabled
                && !isSdActive(ext);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = false;
            mg.autoCompressionEnabled = false;
            mg.recallEnabled = false;
            mg.llmVisibleRecentMessages = 5;
            resetBuiltInStatusbarTagFilterIfExact(ext);
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = true;
            st.preRequestEnabled = false;
            const curProvider = String(st.provider || '').trim().toLowerCase();
            if (!curProvider || (curProvider === 'tavily' && !hasConfiguredSecret(ctx, 'api_key_tavily'))) {
                st.provider = 'ddg';
            }
            syncCheckboxEl('search_tools_enabled', true);
            syncCheckboxEl('search_tools_pre_request_enabled', false);
            syncSelectEl('search_tools_provider', st.provider);
            setFunctionCallingInCtx(ctx, true);

            const orch = ensureObj(ext, 'orchestrator');
            ctx.getExtensionApi?.('orchestrator')?.ensureFactoryPreset?.(orch, 'director', 'default-full');
            orch.enabled = true;
            orch.executionMode = 'director';
            orch.singleAgentModeEnabled = false;
            const activeIds = ensureObj(orch, 'activePresetIds');
            activeIds.director = 'default-full';
            syncCheckboxEl('orchestrator_drawer_enabled', true);

            setAllSdEnabled(ext, false);
        },
    },
]);

/** 查找当前宿主设置匹配的开箱方案 ID（若用户自定义了组合则返回空字符串）。 */
export function matchSimplePresetBundle(ctx) {
    if (!ctx?.extensionSettings) return '';
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        try {
            if (bundle.matches(ctx)) return bundle.id;
        } catch { /* ignore faulty matcher */ }
    }
    return '';
}

/** 套用指定 ID 的奶人版开箱预制方案包，返回方案对象或 null。 */
export function applySimplePresetBundle(bundleId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return null;
    const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
    if (!bundle) return null;
    bundle.apply(ctx);
    persistAndNotify(ctx, registry, { emitOrchChanged: true });
    return bundle;
}

function bundleDimMismatches(bundle, ctx) {
    const exp = bundle?.expect;
    if (!exp) return Number.POSITIVE_INFINITY;
    const ext = ctx?.extensionSettings || {};
    const mem = matchMemoryQuickTier(ctx);
    const search = matchSearchSimplePreset(ext.search_tools);
    const sd = matchSdQuickTier(ctx);
    const orch = matchOrchQuickTier(ctx);
    let diff = 0;
    if (exp.memory === 'off') {
        if (mem !== 'off') diff++;
    } else if (exp.memory === 'managed') {
        if (mem !== 'managed') diff++;
    } else if (mem === 'off' || mem === 'managed') {
        diff++;
    }
    if (exp.filter && exp.memory !== 'off' && mem !== 'off') {
        const isStatusbar = hasStatusbarTagFiltered(ext);
        if ((exp.filter === 'statusbar') !== isStatusbar) diff++;
    }
    if (exp.search === 'on') {
        if (search === 'off') diff++;
    } else if (search !== exp.search) {
        diff++;
    }
    if (sd !== exp.sd) diff++;
    if (orch !== exp.orch) diff++;
    if (exp.fc === true && !ctx?.chatCompletionSettings?.function_calling) diff++;
    return diff;
}

/**
 * 当前设置不完全匹配任何方案时，找出最接近的方案与相差项数（供首页「基于某方案 · 改了 N 项」与备份标签共用）。
 * @returns {{ id: string, exact: boolean, changed: number } | null}
 */
export function nearestSimplePresetBundle(ctx) {
    if (!ctx?.extensionSettings) return null;
    const exactId = matchSimplePresetBundle(ctx);
    if (exactId) return { id: exactId, exact: true, changed: 0 };
    let best = null;
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        let diff;
        try {
            diff = bundleDimMismatches(bundle, ctx);
        } catch {
            continue;
        }
        if (!Number.isFinite(diff)) continue;
        if (!best || diff < best.changed) best = { id: bundle.id, exact: false, changed: Math.max(1, diff) };
    }
    return best;
}

/** 「基于「长剧情防遗忘」· 改了 2 项」这类自定义组合说明；完全匹配某方案时返回空串。 */
export function describeCustomCombo(ctx) {
    const near = nearestSimplePresetBundle(ctx);
    if (!near || near.exact) return '';
    const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === near.id);
    if (!bundle) return '';
    return i18nFormat('Based on "${0}" · ${1} changed', bundle.title(), near.changed);
}
