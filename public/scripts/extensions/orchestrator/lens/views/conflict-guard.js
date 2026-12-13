// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 记忆图自动管线 vs 导演模式记忆子代理的冲突检测与风险提示。
// 当记忆图同时开启了自动提取/自动压缩/自动召回，且当前导演方案包含记忆侦察或
// 记忆整理子代理时，提示双轨重复执行风险，并提供一键交由编排接管操作。

import { h } from '../../../../lens-shared/util.js';
import { notifyOrchSettingsChanged } from '../../settings-events.js';
import { i18n, i18nFormat, listSeparator } from '../i18n.js';
import { icon } from '../icons.js';
import { button } from '../ui/components.js';

const MEMORY_SUBAGENT_IDS = new Set(['memory_scout', 'memory_curator']);

async function persistSettings(liveCtx) {
    if (typeof liveCtx?.saveSettings === 'function') {
        const outcome = await liveCtx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
        return outcome;
    }
    liveCtx?.saveSettingsDebounced?.();
    return undefined;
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
 * 将记忆图自动任务交由编排接管并持久化设置，保存失败时回滚接管状态。
 */
export async function handoffMemoryGraphToOrchestration({ ctx = null, onResolved = null, notify = null, throwOnError = false } = {}) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const mgApi = liveCtx?.getExtensionApi?.('memory-graph') || null;
    if (typeof mgApi?.setManagedByOrchestration !== 'function') {
        throw new Error(i18n('Memory Graph extension API is unavailable.'));
    }

    const prevManaged = typeof mgApi.isManagedByOrchestration === 'function'
        ? Boolean(mgApi.isManagedByOrchestration())
        : false;
    let transitioned = false;

    try {
        const res = await mgApi.setManagedByOrchestration(true);
        if (res && typeof res === 'object' && res.ok === false) {
            throw new Error(i18n('Failed to hand off Memory Graph to Orchestration.'));
        }
        transitioned = true;
        await persistSettings(liveCtx);
        notifyOrchSettingsChanged();
        liveCtx?.getExtensionApi?.('workbench')?.notify?.();
        notify?.(i18n('Memory Graph handed off to Orchestration.'));
        await onResolved?.();
        return true;
    } catch (err) {
        if (transitioned && !prevManaged) {
            try {
                await mgApi.setManagedByOrchestration(false);
            } catch (rollbackErr) {
                console.error('[orchestrator] Failed to roll back Memory Graph handoff after save error', rollbackErr);
            }
        }
        if (throwOnError) throw err;
        const msg = String(err?.message || err || i18n('Failed to hand off Memory Graph to Orchestration.'));
        if (typeof notify === 'function') {
            notify(msg, { error: true });
        } else {
            console.error('[orchestrator] Memory Graph handoff failed', err);
        }
        return false;
    }
}

/**
 * 创建「交由编排接管」操作按钮（供冲突卡片与顶部提示条复用）。
 */
export function createConflictHandoffButton({ ctx = null, onResolved = null, notify = null } = {}) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const mgApi = liveCtx?.getExtensionApi?.('memory-graph') || null;
    if (typeof mgApi?.setManagedByOrchestration !== 'function') return null;

    let pending = false;
    const btn = button(i18n('Hand off to Orchestration'), async () => {
        if (pending) return;
        pending = true;
        btn.disabled = true;
        try {
            await handoffMemoryGraphToOrchestration({ ctx: liveCtx, onResolved, notify });
        } finally {
            pending = false;
            if (btn.isConnected) btn.disabled = false;
        }
    }, { primary: true, small: true, className: 'ol-conflict-action' });
    return btn;
}

/**
 * 渲染双轨冲突提示卡片；无冲突时返回 null。
 */
export function renderMemoryConflictCard({ ctx = null, mode = '', profile = null, onResolved = null, notify = null } = {}) {
    const liveCtx = ctx || globalThis.Luker?.getContext?.() || null;
    const { hasConflict, activeItems } = detectMemoryGraphDirectorConflict({ ctx: liveCtx, mode, profile });
    if (!hasConflict) return null;

    const listText = activeItems.join(listSeparator());
    const actionBtn = createConflictHandoffButton({ ctx: liveCtx, onResolved, notify });

    return h('section', { class: 'ol-conflict-card', role: 'alert' },
        h('div', { class: 'ol-conflict-head' },
            icon('alert', { size: 15 }),
            h('strong', { text: i18n('Memory Graph & Director dual-pipeline conflict') })),
        h('p', {
            class: 'ol-conflict-body',
            text: i18nFormat('Memory Graph currently has ${0} enabled while this Director profile runs memory sub-agents. Running both doubles token usage and causes duplicate extractions or recalls.', listText),
        }),
        actionBtn ? h('div', { class: 'ol-conflict-actions' }, actionBtn) : null);
}
