// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 记忆图自动管线 vs 导演模式记忆子代理的冲突检测与一键互斥守卫。
// 当记忆图同时开启了自动提取/自动压缩/自动召回，且当前导演方案包含记忆侦察或
// 记忆整理子代理时，提示双轨重复执行风险，并提供一键交由编排托管的操作按钮。

import { h } from '../../../../lens-shared/util.js';
import { i18n, i18nFormat, listSeparator } from '../i18n.js';
import { icon } from '../icons.js';
import { button } from '../ui/components.js';
import { getWorkbenchApi } from '../../../../lens-shared/workbench-api.js';
import { saveSettingsChecked } from '../../../../lens-shared/model/patch.js';

const MEMORY_SUBAGENT_IDS = new Set(['memory_scout', 'memory_curator']);

/**
 * 轻量持久化宿主设置，避免静态导入 `source-write.js -> defaults.js`
 * 而拉入对 `Luker.getContext().constants` 的顶层强依赖。
 */
async function persistMemoryGraphSettings(liveCtx) {
    if (typeof liveCtx?.saveSettings === 'function') {
        await saveSettingsChecked(liveCtx);
        return;
    }
    if (typeof liveCtx?.saveSettings === 'function') {
        let saved = false;
        await liveCtx.saveSettings(0, { onSaved: () => { saved = true; } });
        if (saved) return;
    }
    liveCtx?.saveSettingsDebounced?.();
}

/**
 * 判断当前编排方案是否启用了导演模式下的记忆子代理（memory_scout / memory_curator）。
 */
export function profileHasDirectorMemorySubagents(mode, profile) {
    if (String(mode || '').toLowerCase() !== 'director') return false;
    const subs = Array.isArray(profile?.subAgents) ? profile.subAgents : [];
    return subs.some((sub) => {
        const id = String(sub?.id || '').trim();
        if (MEMORY_SUBAGENT_IDS.has(id)) return true;
        const customTools = sub?.tools?.custom;
        if (customTools && typeof customTools === 'object') {
            return Object.entries(customTools).some(([toolKey, enabled]) => enabled === true && toolKey.startsWith('memory_'));
        }
        return false;
    });
}

/**
 * 检测记忆图自动任务与导演模式记忆子代理是否存在双轨冲突。
 *
 * @param {{ ctx?: object|null, mode?: string, profile?: object|null }} args
 * @returns {{ hasConflict: boolean, activeItems: string[] }}
 */
export function detectMemoryGraphDirectorConflict({ ctx = null, mode = '', profile = null } = {}) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const mg = liveCtx?.getExtensionApi?.('memory-graph')?.getAutoTaskState?.();
    if (!mg || !mg.enabled) {
        return { hasConflict: false, activeItems: [] };
    }
    if (!profileHasDirectorMemorySubagents(mode, profile)) {
        return { hasConflict: false, activeItems: [] };
    }
    const activeItems = [];
    if (mg.autoExtraction) activeItems.push(i18n('Auto-extraction'));
    if (mg.autoCompression) activeItems.push(i18n('Auto-compression'));
    if (mg.recall) activeItems.push(i18n('Auto-recall'));
    return {
        hasConflict: activeItems.length > 0,
        activeItems,
    };
}

/**
 * 一键暂停记忆图的自动提取、自动压缩与自动召回，将记忆读写交由编排器子代理统一托管。
 */
export async function handoffMemoryGraphToOrchestrator(ctx = null) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const memoryApi = liveCtx?.getExtensionApi?.('memory-graph');
    if (typeof memoryApi?.setManagedByOrchestration !== 'function') return false;
    memoryApi.setManagedByOrchestration(true);
    await persistMemoryGraphSettings(liveCtx);
    try {
        if (liveCtx?.eventTypes?.SETTINGS_UPDATED) {
            liveCtx.eventSource?.emit?.(liveCtx.eventTypes.SETTINGS_UPDATED);
        }
    } catch { /* 事件派发失败不影响已保存的配置 */ }
    getWorkbenchApi(liveCtx)?.notify?.();
    return true;
}

/**
 * 渲染双轨冲突提示卡片；无冲突时返回 null。
 */
export function renderMemoryConflictCard({ ctx = null, mode = '', profile = null, onResolved = null, notify = null } = {}) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const { hasConflict, activeItems } = detectMemoryGraphDirectorConflict({ ctx: liveCtx, mode, profile });
    if (!hasConflict) return null;

    const listText = activeItems.join(listSeparator());
    return h('section', { class: 'ol-conflict-card', role: 'alert' },
        h('div', { class: 'ol-conflict-head' },
            icon('alert', { size: 15 }),
            h('strong', { text: i18n('Memory Graph & Director dual-pipeline conflict') })),
        h('p', {
            class: 'ol-conflict-body',
            text: i18nFormat('Memory Graph currently has ${0} enabled while this Director profile runs memory sub-agents. Running both doubles token usage and causes duplicate extractions or recalls.', listText),
        }),
        h('div', { class: 'ol-conflict-actions' },
            button(i18n('Hand off to Orchestrator (pause Memory Graph auto-extract/recall)'), async () => {
                try {
                    const ok = await handoffMemoryGraphToOrchestrator(liveCtx);
                    if (ok) {
                        notify?.(i18n('Memory Graph auto-extraction, compression, and recall paused. Orchestrator is now in charge.'));
                        onResolved?.();
                    }
                } catch (err) {
                    notify?.(String(err?.message || err), { error: true });
                }
            }, { className: 'ol-btn-sm ol-btn-primary' })));
}
