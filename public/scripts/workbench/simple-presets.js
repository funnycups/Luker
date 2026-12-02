// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 奶人版工作台 · 声明式开箱预制方案包注册表（SIMPLE_PRESET_BUNDLES）
// ============================================================================
//
// 给维护者与作者的扩展说明：
//   往下方 `SIMPLE_PRESET_BUNDLES` 数组中直接追加一个对象，就能在「奶人版工作台」
//   顶部「开箱预制方案」卡片网格中自动多出一张开箱即用的方案卡片，无需改 UI 代码。
//
// 每条方案对象的字段约定：
//   - id        {string}                全局唯一方案 ID（建议小写连字符，如 'my-bundle'）
//   - title     {() => string}          卡片标题（走 i18n 或直接返回中文字符串）
//   - desc      {() => string}          一句话说明这套方案会打开/关闭什么
//   - badge     {() => string}          右上角角标文案（如「推荐」「轻消耗」「高增强」）
//   - badgeTone {'ok'|'warn'|'neutral'} 角标配色语义
//   - tone      {string}                卡片左侧主题色（memory / orch / other / sd / preset）
//   - tags      {() => string[]}        底部 2~3 枚短标签
//   - matches   {(ctx) => boolean}      判断当前宿主设置是否正好符合这套方案（用于高亮「当前生效」）
//   - apply     {(ctx) => void}         点击卡片后真正写入 extensionSettings / chatCompletionSettings
//                                       并同步原生抽屉控件；落盘与通知由调用方统一完成。
//
// 纪律红线：本文件严禁直接 import extensions/*、extensions.js 或 script.js，
// 所有读写一律通过 Luker.getContext() 的 extensionSettings / chatCompletionSettings 与 DOM 同步完成。

import { i18n, i18nFormat } from './i18n.js';

const SD_FLAGS = [
    ['interactive_mode', 'sd_interactive_mode'],
    ['function_tool', 'sd_function_tool'],
    ['wand_visible', 'sd_wand_visible'],
    ['command_visible', 'sd_command_visible'],
];

const TAG_FILTER_CHANGED_EVENT = 'memory-lens:tagfilter';
const ORCH_CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

function isSdActive(ext) {
    const sd = ext?.sd;
    if (!sd || typeof sd !== 'object') return false;
    return Boolean(
        sd.illustration?.enabled
        || sd.interactive_mode
        || sd.function_tool
        || sd.wand_visible
        || sd.command_visible,
    );
}

function hasConfiguredSecret(ctx, key) {
    const val = ctx?.secrets?.state?.[key];
    if (Array.isArray(val)) return val.length > 0;
    return Boolean(val);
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

function ensureBasicThinkFilter(ext) {
    const lens = ensureObj(ext, 'memory_lens');
    const raw = lens.tagFilter;
    if (!raw || typeof raw !== 'object') {
        lens.tagFilter = {
            enabled: true,
            active: 'default',
            presets: [{ id: 'default', name: i18n('Default'), black: 'think, thinking', white: '' }],
            mirrorPrompt: true,
        };
    } else {
        raw.enabled = true;
        if (!Array.isArray(raw.presets) || raw.presets.length === 0) {
            raw.presets = [{ id: 'default', name: i18n('Default'), black: 'think, thinking', white: '' }];
            raw.active = 'default';
        }
        if (raw.mirrorPrompt === undefined) {
            raw.mirrorPrompt = true;
        }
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
// 联网搜索奶人版 3 档快选（与 search-tools/simple-presets.js 字段 100% 对齐）
// ---------------------------------------------------------------------------

export function listSearchSimplePresets() {
    return [
        { value: 'off', label: i18n('Off (Simple)') },
        { value: 'free-auto', label: i18n('Ready-to-use free search') },
        { value: 'pro-key', label: i18n('High-quality search (API key)') },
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
    } else if (presetId === 'free-auto') {
        st.enabled = true;
        st.preRequestEnabled = false;
        st.provider = 'ddg';
        syncCheckboxEl('search_tools_enabled', true);
        syncSelectEl('search_tools_provider', 'ddg');
        setFunctionCallingInCtx(ctx, true);
    } else if (presetId === 'pro-key') {
        st.enabled = true;
        st.preRequestEnabled = false;
        st.provider = 'tavily';
        syncCheckboxEl('search_tools_enabled', true);
        syncSelectEl('search_tools_provider', 'tavily');
        setFunctionCallingInCtx(ctx, true);
    } else {
        return false;
    }
    persistAndNotify(ctx, registry);
    return true;
}

// ---------------------------------------------------------------------------
// 4 大模块实时大白话预设识别（供奶人版首页每张功能卡实时展示「当前预设：…」）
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
    const updateEvery = Math.max(1, Math.floor(Number(mg?.updateEvery) || 2));
    const batch = Math.max(1, Math.floor(Number(mg?.extractBatchTurns) || 2));
    const excludeRaw = Number(mg?.extractExcludeRecentTurns);
    const exclude = Math.max(0, Math.floor(Number.isFinite(excludeRaw) ? excludeRaw : 0));
    const visMissing = mg?.llmVisibleRecentMessages === '' || mg?.llmVisibleRecentMessages === null || mg?.llmVisibleRecentMessages === undefined;
    const visRaw = visMissing ? 5 : Number(mg?.llmVisibleRecentMessages);
    const visible = Math.max(0, Math.floor(Number.isFinite(visRaw) ? visRaw : 5));
    if (updateEvery === 3 && batch === 3 && exclude === 0 && visible === 0) return i18n('Light & thrifty');
    if (updateEvery === 2 && batch === 2 && exclude === 0 && visible === 5) return i18n('Balanced (Recommended)');
    if (updateEvery === 1 && batch === 1 && exclude === 0 && visible === 5) return i18n('Fine tracking');
    return i18n('Custom cadence');
}

/** 读取 4 大常用功能当前生效的大白话预设标签，供奶人版首页卡片实时展示。 */
export function describeModuleSimplePresets(ctx) {
    const ext = ctx?.extensionSettings || {};
    const mg = ext.memory_graph || {};
    const st = ext.search_tools || {};
    const orch = ext.orchestrator || {};
    const sd = ext.sd || {};

    // 1. 记忆图
    let memory;
    if (!mg.enabled) {
        memory = { enabled: false, presetId: 'off', statusText: i18n('Not enabled') };
    } else {
        const genre = matchMemoryGenreLabel(mg.nodeTypeSchema);
        const managedByOrch = mg.autoExtractionEnabled === false
            && mg.autoCompressionEnabled === false
            && mg.recallEnabled === false;
        const detail = managedByOrch ? i18n('Managed by Orchestration') : matchMemoryStrengthLabel(mg);
        memory = {
            enabled: true,
            presetId: managedByOrch ? 'managed' : 'active',
            statusText: i18nFormat('Current preset: ${0}', i18nFormat('${0} · ${1}', genre, detail)),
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
        hasTavilyKey: hasConfiguredSecret(ctx, 'api_key_tavily'),
        statusText: searchPresetId === 'off'
            ? i18n('Not enabled')
            : i18nFormat('Current preset: ${0}', searchLabelMap[searchPresetId] || i18n('Custom advanced search')),
    };

    // 3. 画图画室
    let sdInfo;
    if (!isSdActive(ext)) {
        sdInfo = { enabled: false, presetId: 'off', statusText: i18n('Not enabled') };
    } else if (sd.illustration?.enabled) {
        sdInfo = {
            enabled: true,
            presetId: 'auto-illustrate',
            statusText: i18nFormat('Current preset: ${0}', i18n('Auto-illustrate story')),
        };
    } else {
        sdInfo = {
            enabled: true,
            presetId: 'manual-studio',
            statusText: i18nFormat('Current preset: ${0}', i18n('Manual studio anytime')),
        };
    }

    // 4. 编排增强（与 orchestrator/lens/simple-presets.js 判定 100% 对齐）
    let orchInfo;
    if (!orch.enabled) {
        orchInfo = { enabled: false, presetId: 'off', statusText: i18n('Not enabled') };
    } else {
        const mode = String(orch.executionMode || 'loop').trim().toLowerCase();
        const dirId = String(orch.activePresetIds?.director || '').trim();
        if (mode === 'loop') {
            orchInfo = {
                enabled: true,
                presetId: 'light-guide',
                statusText: i18nFormat('Current preset: ${0}', i18n('Light Story Guide')),
            };
        } else if (mode === 'director' && Boolean(mg?.enabled) && (dirId === 'default-full' || !dirId)) {
            orchInfo = {
                enabled: true,
                presetId: 'director-memory',
                statusText: i18nFormat('Current preset: ${0}', i18n('Auto Memory Director')),
            };
        } else if (mode === 'director' && (dirId === 'default' || (!dirId && !mg?.enabled))) {
            orchInfo = {
                enabled: true,
                presetId: 'director-standard',
                statusText: i18nFormat('Current preset: ${0}', i18n('Standard Director Stage')),
            };
        } else {
            orchInfo = {
                enabled: true,
                presetId: 'custom',
                statusText: i18nFormat('Current preset: ${0}', i18n('Custom advanced orchestration')),
            };
        }
    }

    return { memory, search_tools, sd: sdInfo, orch: orchInfo };
}

/**
 * 奶人版开箱预制方案包注册数组。
 * 以后新增/调整官方或作者推荐方案，只需在这里增删条目即可。
 */
export const SIMPLE_PRESET_BUNDLES = Object.freeze([
    {
        id: 'pure-chat',
        title: () => i18n('Pure Chat'),
        desc: () => i18n('Disable Memory Graph, Web Search, Orchestration, and Image Generation for clean, zero-overhead chats.'),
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
            syncCheckboxEl('memory_graph_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            setAllSdEnabled(ext, false);
        },
    },
    {
        id: 'long-story-memory',
        title: () => i18n('Long Story Memory'),
        desc: () => i18n('Enable Memory Graph with the default 4-category schema, auto extract/compress/recall, and basic thought-tag filtering, and disable Orchestration to prevent double runs.'),
        badge: () => i18n('Recommended'),
        badgeTone: 'ok',
        tone: 'memory',
        tags: () => [i18n('Light cost'), i18n('Auto memory')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            const mg = ext.memory_graph;
            return Boolean(mg?.enabled)
                && mg.autoExtractionEnabled !== false
                && mg.autoCompressionEnabled !== false
                && mg.recallEnabled !== false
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
            // 与记忆图「均衡推荐」强度预设字段 100% 对齐
            mg.updateEvery = 2;
            mg.extractBatchTurns = 2;
            mg.extractExcludeRecentTurns = 0;
            mg.llmVisibleRecentMessages = 5;
            // 若曾清空过结构，自动回退到 memory-graph 内置通用 4 类默认模板（不覆盖用户自定义结构）
            if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) {
                delete mg.nodeTypeSchema;
            }
            ensureBasicThinkFilter(ext);
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            const st = ensureObj(ext, 'search_tools');
            st.enabled = false;
            st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', false);
        },
    },
    {
        id: 'web-research',
        title: () => i18n('Web Research'),
        desc: () => i18n('Enable on-demand Web Search with the zero-config default engine and turn on Function Calling automatically, with Orchestration disabled.'),
        badge: () => i18n('Light cost'),
        badgeTone: 'ok',
        tone: 'other',
        tags: () => [i18n('Default zero-config engine'), i18n('On-demand search')],
        matches(ctx) {
            const ext = ctx?.extensionSettings || {};
            return Boolean(ext.search_tools?.enabled)
                && Boolean(ctx?.chatCompletionSettings?.function_calling)
                && !ext.orchestrator?.enabled
                && !ext.memory_graph?.enabled;
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            const st = ensureObj(ext, 'search_tools');
            st.enabled = true;
            st.preRequestEnabled = false;
            // 对齐「免配置开箱搜」预设，确保零 Key 即可开箱联网
            st.provider = 'ddg';
            syncCheckboxEl('search_tools_enabled', true);
            syncSelectEl('search_tools_provider', 'ddg');
            setFunctionCallingInCtx(ctx, true);

            ensureObj(ext, 'orchestrator').enabled = false;
            syncCheckboxEl('orchestrator_drawer_enabled', false);

            ensureObj(ext, 'memory_graph').enabled = false;
            syncCheckboxEl('memory_graph_drawer_enabled', false);
        },
    },
    {
        id: 'all-in-director',
        title: () => i18n('Full Auto Story Boost'),
        desc: () => i18n('Enable Memory Graph, Web Search, and Director Orchestration (Memory + Search preset), and pause Memory Graph built-in auto tasks to avoid duplicate runs.'),
        badge: () => i18n('High boost'),
        badgeTone: 'warn',
        tone: 'orch',
        tags: () => [i18n('Memory + Search'), i18n('Director mode')],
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
                && Boolean(ext.search_tools?.enabled);
        },
        apply(ctx) {
            const ext = ctx.extensionSettings;
            // 1. 开启记忆图数据底座，并自动暂停内置自动提取/压缩/召回三项，彻底避免与导演记忆子代理双跑冲突
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = false;
            mg.autoCompressionEnabled = false;
            mg.recallEnabled = false;
            syncCheckboxEl('memory_graph_drawer_enabled', true);

            // 2. 开启联网搜索底层能力（与免配置开箱搜对齐，已配高质量搜索引擎则保留）
            const st = ensureObj(ext, 'search_tools');
            st.enabled = true;
            st.preRequestEnabled = false;
            if (!String(st.provider || '').trim()) {
                st.provider = 'ddg';
            }
            syncCheckboxEl('search_tools_enabled', true);
            syncSelectEl('search_tools_provider', st.provider);
            setFunctionCallingInCtx(ctx, true);

            // 3. 开启全自动记忆导演预设（director + default-full）
            const orch = ensureObj(ext, 'orchestrator');
            orch.enabled = true;
            orch.executionMode = 'director';
            orch.singleAgentModeEnabled = false;
            const activeIds = ensureObj(orch, 'activePresetIds');
            activeIds.director = 'default-full';
            syncCheckboxEl('orchestrator_drawer_enabled', true);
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
