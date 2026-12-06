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
// 纪律红线：本文件保持零跨插件导入与零 `defaults.js` 顶层强依赖；
// 编排自己的配置经 `Luker.getContext()` 读写，记忆图只经它的公开接口
// `getExtensionApi('memory-graph')`（isEnabled / setManagedByOrchestration）联动。
// 同一组档位也是工作台奶人版的 quickTiers（见 ../settings-def.js）。

import { i18n } from './i18n.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { notifyOrchSettingsChanged } from '../settings-events.js';

function resolveCtx(ctx = null) {
    return ctx || globalThis.Luker?.getContext?.() || null;
}

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

function memoryApi(ctx) {
    const api = ctx?.getExtensionApi?.('memory-graph');
    return api && typeof api === 'object' ? api : null;
}

function memoryEnabled(ctx) {
    return Boolean(memoryApi(ctx)?.isEnabled?.());
}

/** 轻量持久化宿主设置，兼容工作台校验保存、宿主 saveSettings 与防抖保存。 */
async function persistHostSettingsLight(ctx) {
    if (typeof ctx?.saveSettings === 'function') {
        await saveSettingsChecked(ctx);
        return;
    }
    ctx?.saveSettingsDebounced?.();
}

/** 编排不再接管记忆图时，把记忆图的三项自动任务还给它（仅在确实处于托管态时）。 */
function releaseManagedMemoryIfNeeded(ctx) {
    const api = memoryApi(ctx);
    if (api?.isManagedByOrchestration?.()) api.setManagedByOrchestration?.(false);
}

/**
 * 编排器奶人版 3 套开箱即用预制方案。
 * 写入编排自己的配置；需要记忆图配合时经它的公开接口完成，点选即生效。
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
            releaseManagedMemoryIfNeeded(ctx);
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
            return activeId === 'default' || (!activeId && !memoryEnabled(ctx));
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
            releaseManagedMemoryIfNeeded(ctx);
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
            const orch = ctx?.extensionSettings?.orchestrator;
            if (!orch?.enabled || String(orch.executionMode || '').toLowerCase() !== 'director') {
                return false;
            }
            const activeId = String(orch.activePresetIds?.director || '').trim();
            return memoryEnabled(ctx) && (activeId === 'default-full' || !activeId);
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

            // 2. 经记忆图公开接口启用记忆图底座并暂停它自带的自动提取/压缩/召回，防止与导演记忆子代理双跑冲突
            memoryApi(ctx)?.setManagedByOrchestration?.(true);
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
    } catch { /* 事件派发失败不影响已保存的配置 */ }
    notifyOrchSettingsChanged();
    getWorkbenchApi(liveCtx)?.notify?.();
    return preset;
}

// ---------------------------------------------------------------------------
// 工作台奶人版档位（quickTiers）：off + 上面 3 套方案
// ---------------------------------------------------------------------------

/** 'off' | 'light-guide' | 'director-standard' | 'director-memory' | ''（高级版自定义）。 */
export function detectOrchestratorTier(ctx = null) {
    const liveCtx = resolveCtx(ctx);
    const orch = liveCtx?.extensionSettings?.orchestrator;
    if (!orch?.enabled) return 'off';
    const mode = String(orch.executionMode || 'loop').trim().toLowerCase();
    const dirId = String(orch.activePresetIds?.director || '').trim();
    if (mode === 'loop') return 'light-guide';
    if (mode === 'director' && memoryEnabled(liveCtx) && (dirId === 'default-full' || !dirId)) return 'director-memory';
    if (mode === 'director' && (dirId === 'default' || (!dirId && !memoryEnabled(liveCtx)))) return 'director-standard';
    return '';
}

/** 同步套用一档（不落盘；保存由调用方负责）。 */
export function applyOrchestratorTier(tierId, ctx = null) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx) return false;
    if (tierId === 'off') {
        const orch = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'orchestrator');
        orch.enabled = false;
        releaseManagedMemoryIfNeeded(liveCtx);
    } else {
        const preset = ORCHESTRATOR_SIMPLE_PRESETS.find(item => item.id === tierId);
        if (!preset) return false;
        preset.apply(liveCtx);
    }
    liveCtx.saveSettingsDebounced?.();
    notifyOrchSettingsChanged();
    return true;
}
