// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    isAnyBuiltinPresetRefSyntax,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../lib/builtin-presets.js';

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
    mode = '',
    ownConnection = '',
    ownPreset = '',
    pluginConnection = '',
    pluginPreset = '',
    fallbackConnection = '',
    fallbackPreset = '',
} = {}) {
    const normalizedMode = String(mode || '').trim();
    const defaultBuiltinId = normalizedMode === 'director'
        ? BUILTIN_PRESET_IDS.agentDirector
        : BUILTIN_PRESET_IDS.pluginOnly;
    if (typeof ctx?.resolveTaskAi === 'function') {
        return ctx.resolveTaskAi({
            role,
            ownConnection,
            ownPreset,
            pluginConnection,
            pluginPreset,
            fallbackConnection,
            fallbackPreset,
            defaultBuiltin: role === 'main'
                ? (normalizedMode === 'director' ? BUILTIN_PRESET_IDS.agentDirector : undefined)
                : defaultBuiltinId,
        });
    }
    const ownConn = String(ownConnection || '').trim();
    const ownPre = String(ownPreset || '').trim();
    const plugConn = String(pluginConnection || '').trim();
    const plugPre = String(pluginPreset || '').trim();
    const fbConn = String(fallbackConnection || '').trim();
    const fbPre = String(fallbackPreset || '').trim();
    const normalizePre = (raw) => (isCurrentPresetSentinel(raw)
        ? ''
        : resolvePluginPresetRef(raw, { defaultBuiltin: defaultBuiltinId }));
    if (role === 'main') {
        const chosenPre = ownPre || plugPre;
        return {
            apiPresetName: ownConn || plugConn || '',
            llmPresetName: chosenPre
                ? normalizePre(chosenPre)
                : (normalizedMode === 'director' ? BUILTIN_PRESET_REFS.agentDirector : ''),
            connectionSource: ownConn ? 'own' : (plugConn ? 'plugin' : 'current'),
            presetSource: ownPre ? 'own' : (plugPre ? 'plugin' : (normalizedMode === 'director' ? 'builtin' : 'current')),
        };
    }
    const cm = ctx?.getExtensionApi?.('connection-manager')?.getState?.();
    const auxConn = String(cm?.auxiliaryProfile || '').trim();
    const auxPre = String(cm?.auxiliaryPreset || '').trim();
    const chosenAuxPre = ownPre || plugPre || fbPre || auxPre;
    return {
        apiPresetName: ownConn || plugConn || fbConn || auxConn || '',
        llmPresetName: chosenAuxPre ? normalizePre(chosenAuxPre) : getOrchestratorDefaultBuiltinRef(normalizedMode),
        connectionSource: ownConn ? 'own' : (plugConn ? 'plugin' : (fbConn ? 'fallback' : (auxConn ? 'auxiliary' : 'current'))),
        presetSource: ownPre ? 'own' : (plugPre ? 'plugin' : (fbPre ? 'fallback' : (auxPre ? 'auxiliary' : 'builtin'))),
    };
}

/**
 * 编排器纯函数：按「内置预设/哨兵 → 角色卡内嵌预设 → 本地全局预设」顺序解析预设名。
 *
 * 本模块保持零 `st-context.js` / DOM 依赖，便于 Jest 单测直接导入。
 * 调用方自行注入 `resolveByName`（通常为 `Luker.getContext().character.presets.resolveByName`）
 * 与目标 `character`。
 *
 * Return shape mirrors `resolveCharacterBoundPresetByName`:
 *   - Built-in ref (`luker:builtin:plugin-only` / `agent-director`)
 *                                              → `{name, preset: null, origin: 'builtin'}`
 *   - Active-main sentinel (`luker:current-preset`)
 *                                              → `{name, preset: null, origin: 'current'}`
 *   - Explicit name found on card              → `{name, preset, origin: 'card'}`
 *   - Explicit name found in local global      → `{name, preset, origin: 'global'}`
 *   - Explicit name missing everywhere         → `{name: explicit, preset: null, origin: null}`
 *     (name preserved for logging / display; `origin: null` marks "unknown"
 *     so downstream classifiers — e.g. the Save-to-Character unembedded-
 *     preset detector — do not misread the reference as a global preset.)
 *   - No explicit, fallback resolves            → same shape, using fallback
 *   - Neither explicit nor fallback given       → `null`
 *
 * @param {object} params
 * @param {string|null|undefined} params.explicitName
 * @param {string|null|undefined} params.fallbackName
 * @param {object|null|undefined} params.character
 * @param {(character: object, name: string) => ({origin: 'card'|'global', name: string, preset: object}|null)|null|undefined} params.resolveByName
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|'builtin'|'current'|null} | null}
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
        if (isCurrentPresetSentinel(name)) {
            return { name: CURRENT_PRESET_SENTINEL, preset: null, origin: 'current' };
        }
        if (isBuiltinPresetRef(name)) {
            return { name, preset: null, origin: 'builtin' };
        }
        if (isAnyBuiltinPresetRefSyntax(name)) {
            return { name, preset: null, origin: null };
        }
        // resolveByName is expected to be card-first-then-global. When it
        // is missing (bootstrap edge / test wiring gap) we cannot look
        // anything up; return `{origin: null}` so callers still get the
        // raw name for logging while explicitly marking it as unresolved.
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

/**
 * Return the built-in preset reference matching an orchestration execution mode.
 * @param {string} [mode]
 * @returns {'luker:builtin:agent-director' | 'luker:builtin:plugin-only'}
 */
export function getOrchestratorDefaultBuiltinRef(mode = '') {
    return String(mode || '').trim() === 'director'
        ? BUILTIN_PRESET_REFS.agentDirector
        : BUILTIN_PRESET_REFS.pluginOnly;
}

/**
 * Resolve an orchestration agent's runtime prompt preset with mode-aware built-in fallback.
 * Empty explicit + empty fallback defaults to `luker:builtin:agent-director` in director mode
 * and `luker:builtin:plugin-only` otherwise; `luker:current-preset` maps `name` to `''`.
 *
 * @param {{
 *   explicitName?: string|null,
 *   fallbackName?: string|null,
 *   mode?: string,
 *   character?: object|null,
 *   resolveByName?: Function|null,
 * }} [params]
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|'builtin'|'current'|null}}
 */
export function resolveModeAwarePromptPreset({
    explicitName,
    fallbackName,
    mode = '',
    character,
    resolveByName,
} = {}) {
    const resolved = resolveCardFirstPresetName({
        explicitName,
        fallbackName,
        character,
        resolveByName,
    });
    if (!resolved) {
        return {
            name: getOrchestratorDefaultBuiltinRef(mode),
            preset: null,
            origin: 'builtin',
        };
    }
    if (resolved.origin === 'current') {
        return {
            name: '',
            preset: null,
            origin: 'current',
        };
    }
    return resolved;
}
