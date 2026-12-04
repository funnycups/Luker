// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 编排增强 · 奶人版声明式预制方案注册表（ORCHESTRATOR_SIMPLE_PRESETS）
// ============================================================================
//
// 给维护者与作者的扩展说明：
//   往下方 `ORCHESTRATOR_SIMPLE_PRESETS` 数组中直接追加一条对象，就能在编排器
//   奶人版「预制方案」页自动多出一张开箱即用的方案卡片，无需改 UI 代码。
//
// 每条方案对象的字段约定：
//   - id        {string}                全局唯一方案 ID（建议小写连字符）
//   - title     {() => string}          卡片标题（走 orchestrator i18n）
//   - badge     {() => string}          右上角角标（如「省流快速」「推荐」「深度控场」）
//   - badgeTone {'ok'|'warn'|'neutral'} 角标语义色
//   - desc      {() => string}          大白话一句话说明这套预制会做什么
//   - tags      {() => string[]}        卡片底部 2 枚短标签
//   - matches   {(ctx) => boolean}      判断当前宿主配置是否匹配该预制（用于高亮「当前使用中」）
//   - apply     {(ctx) => void}         点击后直接写入 extensionSettings 并同步扩展抽屉复选框；
//                                       落盘持久化与事件通知由 `applyOrchestratorSimplePreset` 统一完成。
//
// 纪律红线：本文件保持零跨插件导入与零 `defaults.js` 顶层强依赖，
// 所有配置读写均通过 `Luker.getContext()` 完成，兼容纯单测环境。

import { i18n } from './i18n.js';

const ORCH_CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';
const ORCH_DRAWER_CHECKBOX_ID = 'orchestrator_drawer_enabled';
const MG_DRAWER_CHECKBOX_ID = 'memory_graph_drawer_enabled';

function resolveCtx(ctx = null) {
    return ctx || globalThis.Luker?.getContext?.() || null;
}

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

/** 同步原生扩展抽屉里的复选框状态（若存在且状态不同则更新，不强依赖 jQuery）。 */
function syncCheckboxEl(id, checked) {
    if (typeof document === 'undefined') return;
    const box = document.getElementById(id);
    if (!box || box.type !== 'checkbox') return;
    if (Boolean(box.checked) !== Boolean(checked)) {
        box.checked = Boolean(checked);
    }
}

/** 轻量持久化宿主设置，兼容工作台校验保存、宿主 saveSettings 与防抖保存。 */
async function persistHostSettingsLight(ctx) {
    if (typeof ctx?.workbench?.saveSettingsChecked === 'function') {
        await ctx.workbench.saveSettingsChecked(ctx);
        return;
    }
    if (typeof ctx?.saveSettings === 'function') {
        let saved = false;
        await ctx.saveSettings(0, { onSaved: () => { saved = true; } });
        if (saved) return;
    }
    ctx?.saveSettingsDebounced?.();
}

function releaseManagedMemoryIfNeeded(ext) {
    const mg = ext?.memory_graph;
    if (!mg || typeof mg !== 'object') return;
    if (mg.autoExtractionEnabled === false && mg.autoCompressionEnabled === false && mg.recallEnabled === false) {
        mg.autoExtractionEnabled = true;
        mg.autoCompressionEnabled = true;
        mg.recallEnabled = true;
    }
}

/**
 * 编排器奶人版 3 套开箱即用预制方案。
 * 均基于真实 `extension_settings.orchestrator` 与 `memory_graph` 字段，点选即生效。
 */
export const ORCHESTRATOR_SIMPLE_PRESETS = Object.freeze([
    {
        id: 'light-guide',
        title: () => i18n('Lightweight Plot Assistant'),
        badge: () => i18n('Fast · Light cost'),
        badgeTone: 'ok',
        desc: () => i18n('Quickly reviews chat and lorebook before each reply to give concise writing guidance. Does not rewrite prose or touch Memory Graph.'),
        tags: () => [i18n('Fast response'), i18n('Does not rewrite prose')],
        matches(ctx) {
            const orch = ctx?.extensionSettings?.orchestrator;
            return Boolean(orch?.enabled)
                && String(orch.executionMode || '').toLowerCase() === 'loop';
        },
        apply(ctx) {
            const ext = ensureObj(ctx, 'extensionSettings');
            const orch = ensureObj(ext, 'orchestrator');
            orch.enabled = true;
            orch.executionMode = 'loop';
            orch.singleAgentModeEnabled = false;
            const activeIds = ensureObj(orch, 'activePresetIds');
            if (!String(activeIds.loop || '').trim() || orch.presetLibraries?.loop?.default) {
                activeIds.loop = 'default';
            }
            releaseManagedMemoryIfNeeded(ext);
            syncCheckboxEl(ORCH_DRAWER_CHECKBOX_ID, true);
        },
    },
    {
        id: 'director-standard',
        title: () => i18n('Standard Director Theater'),
        badge: () => i18n('Recommended'),
        badgeTone: 'ok',
        desc: () => i18n('A director plans the scene and polishes the reply using the lightweight director preset without Memory Graph. Great for standalone orchestration.'),
        tags: () => [i18n('Director theater'), i18n('Standalone orchestration')],
        matches(ctx) {
            const ext = ctx?.extensionSettings;
            const orch = ext?.orchestrator;
            if (!orch?.enabled || String(orch.executionMode || '').toLowerCase() !== 'director') {
                return false;
            }
            const activeId = String(orch.activePresetIds?.director || '').trim();
            // 显式指向无记忆图轻量版 default，或尚未播种且未启用记忆图时视为标准导演剧场
            return activeId === 'default' || (!activeId && !ext?.memory_graph?.enabled);
        },
        apply(ctx) {
            const ext = ensureObj(ctx, 'extensionSettings');
            const orch = ensureObj(ext, 'orchestrator');
            ctx?.getExtensionApi?.('orchestrator')?.ensureFactoryPreset?.(orch, 'director', 'default');
            orch.enabled = true;
            orch.executionMode = 'director';
            orch.singleAgentModeEnabled = false;
            const activeIds = ensureObj(orch, 'activePresetIds');
            activeIds.director = 'default';
            releaseManagedMemoryIfNeeded(ext);
            syncCheckboxEl(ORCH_DRAWER_CHECKBOX_ID, true);
        },
    },
    {
        id: 'director-memory',
        title: () => i18n('Full-Auto Memory Director'),
        badge: () => i18n('Deep control'),
        badgeTone: 'warn',
        desc: () => i18n('Runs the full Director team together with Memory Graph, and automatically pauses Memory Graph built-in auto-extract, compression, and recall to avoid duplicate runs.'),
        tags: () => [i18n('Director + Memory Graph'), i18n('Auto-prevents duplicate runs')],
        matches(ctx) {
            const ext = ctx?.extensionSettings;
            const orch = ext?.orchestrator;
            const mg = ext?.memory_graph;
            if (!orch?.enabled || String(orch.executionMode || '').toLowerCase() !== 'director') {
                return false;
            }
            const activeId = String(orch.activePresetIds?.director || '').trim();
            return Boolean(mg?.enabled) && (activeId === 'default-full' || !activeId);
        },
        apply(ctx) {
            const ext = ensureObj(ctx, 'extensionSettings');
            // 1. 启用编排导演模式并选中完整版（default-full：记忆图 + 搜索）
            const orch = ensureObj(ext, 'orchestrator');
            ctx?.getExtensionApi?.('orchestrator')?.ensureFactoryPreset?.(orch, 'director', 'default-full');
            orch.enabled = true;
            orch.executionMode = 'director';
            orch.singleAgentModeEnabled = false;
            const activeIds = ensureObj(orch, 'activePresetIds');
            activeIds.director = 'default-full';
            syncCheckboxEl(ORCH_DRAWER_CHECKBOX_ID, true);

            // 2. 自动启用记忆图底座，并暂停记忆图自带的自动提取/自动压缩/自动召回三项，防止与导演记忆子代理双跑冲突
            const mg = ensureObj(ext, 'memory_graph');
            mg.enabled = true;
            mg.autoExtractionEnabled = false;
            mg.autoCompressionEnabled = false;
            mg.recallEnabled = false;
            syncCheckboxEl(MG_DRAWER_CHECKBOX_ID, true);
        },
    },
]);

/**
 * 探测当前宿主设置匹配的奶人版编排预制方案 ID。
 * 若未启用编排或用户使用了高级版自定义方案，返回空字符串 `''`。
 *
 * @param {object|null} [ctx]
 * @returns {string}
 */
export function matchOrchestratorSimplePreset(ctx = null) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx?.extensionSettings?.orchestrator) return '';
    for (const preset of ORCHESTRATOR_SIMPLE_PRESETS) {
        try {
            if (preset.matches(liveCtx)) return preset.id;
        } catch { /* 容错跳过异常匹配器 */ }
    }
    return '';
}

/**
 * 套用指定的奶人版编排预制方案：写入配置、落盘持久化并通知宿主与工作台刷新。
 *
 * @param {string} presetId
 * @param {object|null} [ctx]
 * @returns {Promise<object|null>} 返回命中的预制对象，未找到返回 null
 */
export async function applyOrchestratorSimplePreset(presetId, ctx = null) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || typeof liveCtx !== 'object') return null;
    const preset = ORCHESTRATOR_SIMPLE_PRESETS.find(item => item.id === presetId);
    if (!preset) return null;

    preset.apply(liveCtx);
    await persistHostSettingsLight(liveCtx);

    try {
        if (liveCtx.eventTypes?.SETTINGS_UPDATED) {
            liveCtx.eventSource?.emit?.(liveCtx.eventTypes.SETTINGS_UPDATED);
        }
        liveCtx.eventSource?.emit?.(ORCH_CONFIG_CHANGED_EVENT);
    } catch { /* 事件派发失败不影响已保存的配置 */ }
    liveCtx.workbench?.notify?.();
    return preset;
}
