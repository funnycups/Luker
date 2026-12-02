// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { isBuiltinVirtualPreset } from '../../lib/builtin-virtual-presets.js';

/**
 * 收集编排方案中引用的、尚未嵌入当前角色卡的对话补全预设名。
 * 内置只读虚拟预设（`isBuiltinVirtualPreset`）视为 `origin: 'builtin'`，
 * 绝不误报为「未嵌入角色卡的全局预设」。
 */
export function collectUnembeddedPresets(profile, character, resolveByName) {
    if (!character || typeof resolveByName !== 'function') return [];

    /** @type {Map<string, Set<string>>} */
    const usagesByName = new Map();

    const addUsage = (name, usage) => {
        const trimmed = String(name || '').trim();
        if (!trimmed) return;
        // 内置虚拟预设无需且不应随角色卡嵌入
        if (isBuiltinVirtualPreset(trimmed)) return;
        const resolved = resolveByName(character, trimmed);
        if (!resolved) return;                    // 未知预设交由运行时回退处理
        if (resolved.origin === 'card') return;   // 已嵌入角色卡
        if (resolved.origin !== 'global') return; // 仅提示本地全局预设
        if (!usagesByName.has(trimmed)) usagesByName.set(trimmed, new Set());
        usagesByName.get(trimmed).add(usage);
    };

    const mode = String(profile?.mode || '').trim();
    if (mode === 'loop') {
        addUsage(profile.promptPresetName, 'loop root prompt preset');
        addUsage(profile.apiPresetName, 'loop root API preset');
    } else if (mode === 'agenda') {
        const planner = profile.planner || {};
        addUsage(planner.plannerPromptPresetName, 'planner prompt preset');
        addUsage(planner.plannerApiPresetName, 'planner API preset');
        const agents = profile.agents && typeof profile.agents === 'object' ? profile.agents : {};
        for (const [id, agent] of Object.entries(agents)) {
            const label = String(agent?.name || id || '').trim() || id;
            addUsage(agent?.promptPresetName, `agent "${label}" prompt preset`);
            addUsage(agent?.apiPresetName, `agent "${label}" API preset`);
        }
    } else if (mode === 'director') {
        const main = profile.mainAgent || {};
        addUsage(main.promptPresetName, 'director main prompt preset');
        addUsage(main.apiPresetName, 'director main API preset');
        const subs = Array.isArray(profile.subAgents) ? profile.subAgents : [];
        for (const sub of subs) {
            const label = String(sub?.name || sub?.id || '').trim() || 'unnamed sub-agent';
            addUsage(sub?.promptPresetName, `sub-agent "${label}" prompt preset`);
            addUsage(sub?.apiPresetName, `sub-agent "${label}" API preset`);
        }
    }
    // spec mode: out of scope (see JSDoc above).

    return Array.from(usagesByName.entries()).map(([name, set]) => ({
        name,
        usages: Array.from(set),
    }));
}
