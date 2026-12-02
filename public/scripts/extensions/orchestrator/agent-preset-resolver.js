// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { BUILTIN_TOOL_CLEAN_PRESET_ID, isBuiltinVirtualPreset } from '../../lib/builtin-virtual-presets.js';

/**
 * 统一封装 `context.resolveTaskAi`（同时兼容未注入 helper 的纯单测环境）：
 *   - `role === 'main'`：仅采用节点显式配置（或可选插件级覆写），留空沿用主聊天高智商模型与主预设；
 *   - `role === 'auxiliary'`：按「节点显式 → 编排插件默认 → 额外回退 → 全局后台打杂模型/预设 → 内置干净虚拟预设」
 *     逐层回退，避免非主笔任务留空时吞入主 RP 破限预设。
 *
 * @param {object|null|undefined} ctx
 * @param {object} [params]
 * @returns {{apiPresetName: string, llmPresetName: string, connectionSource?: string, presetSource?: string}}
 */
export function resolveOrchestratorTaskAi(ctx, {
    role = 'auxiliary',
    ownConnection = '',
    ownPreset = '',
    pluginConnection = '',
    pluginPreset = '',
    fallbackConnection = '',
    fallbackPreset = '',
} = {}) {
    if (typeof ctx?.resolveTaskAi === 'function') {
        return ctx.resolveTaskAi({
            role,
            ownConnection,
            ownPreset,
            pluginConnection,
            pluginPreset,
            fallbackConnection,
            fallbackPreset,
        });
    }
    const ownConn = String(ownConnection || '').trim();
    const ownPre = String(ownPreset || '').trim();
    const plugConn = String(pluginConnection || '').trim();
    const plugPre = String(pluginPreset || '').trim();
    const fbConn = String(fallbackConnection || '').trim();
    const fbPre = String(fallbackPreset || '').trim();
    if (role === 'main') {
        return {
            apiPresetName: ownConn || plugConn || '',
            llmPresetName: ownPre || plugPre || '',
            connectionSource: ownConn ? 'own' : (plugConn ? 'plugin' : 'current'),
            presetSource: ownPre ? 'own' : (plugPre ? 'plugin' : 'current'),
        };
    }
    const cm = ctx?.extensionSettings?.connectionManager;
    const auxConn = String(cm?.auxiliaryProfile || '').trim();
    const auxPre = String(cm?.auxiliaryPreset || '').trim();
    return {
        apiPresetName: ownConn || plugConn || fbConn || auxConn || '',
        llmPresetName: ownPre || plugPre || fbPre || auxPre || BUILTIN_TOOL_CLEAN_PRESET_ID,
        connectionSource: ownConn ? 'own' : (plugConn ? 'plugin' : (fbConn ? 'fallback' : (auxConn ? 'auxiliary' : 'current'))),
        presetSource: ownPre ? 'own' : (plugPre ? 'plugin' : (fbPre ? 'fallback' : (auxPre ? 'auxiliary' : 'builtin'))),
    };
}

/**
 * 编排器纯函数：按「内置虚拟预设 → 角色卡内嵌预设 → 本地全局预设」顺序解析预设名。
 *
 * 本模块保持零 `st-context.js` / DOM 依赖，便于 Jest 单测直接导入。
 * 调用方自行注入 `resolveByName`（通常为 `Luker.getContext().character.presets.resolveByName`）
 * 与目标 `character`。
 *
 * 返回值形态：
 *   - 命中内置只读虚拟预设（如 `luker:builtin-tool-clean`）→ `{ name, preset: null, origin: 'builtin' }`
 *   - 命中角色卡内嵌预设 → `{ name, preset, origin: 'card' }`
 *   - 命中本地全局预设 → `{ name, preset, origin: 'global' }`
 *   - 两处均缺失 → `{ name, preset: null, origin: null }`
 *   - 显式值与回退值均为空 → `null`
 *
 * @param {object} params
 * @param {string|null|undefined} params.explicitName 节点自身的 `apiPresetName` / `promptPresetName`
 * @param {string|null|undefined} params.fallbackName 编排全局回退值
 * @param {object|null|undefined} params.character 当前角色卡对象
 * @param {Function|null|undefined} params.resolveByName 角色卡优先查找器
 * @returns {{name: string, preset: object|null, origin: 'builtin'|'card'|'global'|null} | null}
 */
export function resolveCardFirstPresetName({
    explicitName,
    fallbackName,
    character,
    resolveByName,
} = {}) {
    const explicit = String(explicitName || '').trim();
    const fallback = String(fallbackName || '').trim();

    const tryLookup = (name) => {
        if (!name) return null;
        // 内置虚拟预设驻留内存，不属于全局预设文件，也无需随角色卡嵌入
        if (isBuiltinVirtualPreset(name)) {
            return { name, preset: null, origin: 'builtin' };
        }
        if (typeof resolveByName !== 'function' || !character) {
            return { name, preset: null, origin: null };
        }
        const hit = resolveByName(character, name);
        if (hit) {
            return {
                name: hit.name,
                preset: hit.preset ?? null,
                origin: hit.origin === 'card' ? 'card' : 'global',
            };
        }
        return { name, preset: null, origin: null };
    };

    if (explicit) return tryLookup(explicit);
    if (fallback) return tryLookup(fallback);
    return null;
}
