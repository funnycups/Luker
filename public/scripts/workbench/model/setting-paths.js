// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版设置路径表（零跨插件导入）：
//   - 每个开箱方案 / 模块档位实际写入的 extensionSettings 与 chatCompletionSettings 路径集中登记在这里；
//   - 「问问」改动记录、按角色卡记住方案与方案失效自检共用同一张表，保证三处口径一致；
//   - 所有读写只产出可 JSON 序列化的数据，刷新页面后仍能按数据写回。

import { SIMPLE_PRESET_BUNDLES, syncCheckboxEl, syncSelectEl } from '../simple-presets.js';

const MAX_VALUE_CHARS = 64 * 1024;

/** 每个模块会被奶人版写入的设置路径（`ext:` = extensionSettings，`chat:` = chatCompletionSettings）。 */
export const MODULE_SETTING_PATHS = Object.freeze({
    memory: Object.freeze([
        'ext:memory_graph.enabled',
        'ext:memory_graph.autoExtractionEnabled',
        'ext:memory_graph.autoCompressionEnabled',
        'ext:memory_graph.recallEnabled',
        'ext:memory_graph.updateEvery',
        'ext:memory_graph.extractBatchTurns',
        'ext:memory_graph.extractExcludeRecentTurns',
        'ext:memory_graph.llmVisibleRecentMessages',
        'ext:memory_graph.nodeTypeSchema',
        'ext:memory_lens.tagFilter',
    ]),
    search_tools: Object.freeze([
        'ext:search_tools.enabled',
        'ext:search_tools.preRequestEnabled',
        'ext:search_tools.provider',
        'chat:function_calling',
    ]),
    sd: Object.freeze([
        'ext:sd.interactive_mode',
        'ext:sd.function_tool',
        'ext:sd.illustration.enabled',
        'ext:sd.illustration.autoGenerate',
        'chat:function_calling',
    ]),
    orch: Object.freeze([
        'ext:orchestrator.enabled',
        'ext:orchestrator.executionMode',
        'ext:orchestrator.singleAgentModeEnabled',
        'ext:orchestrator.activePresetIds.loop',
        'ext:orchestrator.activePresetIds.director',
    ]),
});

/** 4 个模块全部路径（去重，保持顺序）。 */
export const ALL_MODULE_SETTING_PATHS = Object.freeze([...new Set(Object.values(MODULE_SETTING_PATHS).flat())]);

/**
 * 方案失效自检：开启某模块时奶人版依赖的路径与类型（必须真实存在于当前 Luker 的已初始化设置里）。
 * 类型用 `|` 分隔表示允许多种。
 */
export const MODULE_REQUIRED_SHAPES = Object.freeze({
    memory: Object.freeze([
        ['ext:memory_graph.enabled', 'boolean'],
        ['ext:memory_graph.autoExtractionEnabled', 'boolean'],
        ['ext:memory_graph.autoCompressionEnabled', 'boolean'],
        ['ext:memory_graph.recallEnabled', 'boolean'],
        ['ext:memory_graph.updateEvery', 'number'],
        ['ext:memory_graph.extractBatchTurns', 'number'],
        ['ext:memory_graph.extractExcludeRecentTurns', 'number'],
        ['ext:memory_graph.llmVisibleRecentMessages', 'number|string|null'],
    ]),
    search_tools: Object.freeze([
        ['ext:search_tools.enabled', 'boolean'],
        ['ext:search_tools.preRequestEnabled', 'boolean'],
        ['ext:search_tools.provider', 'string'],
        ['chat:function_calling', 'boolean|optional'],
    ]),
    sd: Object.freeze([
        ['ext:sd.interactive_mode', 'boolean'],
        ['ext:sd.function_tool', 'boolean'],
        ['ext:sd.illustration.enabled', 'boolean'],
        ['ext:sd.illustration.autoGenerate', 'boolean'],
    ]),
    orch: Object.freeze([
        ['ext:orchestrator.enabled', 'boolean'],
        ['ext:orchestrator.executionMode', 'string'],
        ['ext:orchestrator.singleAgentModeEnabled', 'boolean'],
        ['ext:orchestrator.activePresetIds', 'object'],
    ]),
});

function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parsePath(path) {
    const raw = String(path || '');
    const idx = raw.indexOf(':');
    if (idx <= 0) return null;
    const root = raw.slice(0, idx);
    const keys = raw.slice(idx + 1).split('.').filter(Boolean);
    if (!keys.length || (root !== 'ext' && root !== 'chat')) return null;
    if (keys.some(k => k === '__proto__' || k === 'constructor' || k === 'prototype')) return null;
    return { root, keys };
}

function rootObject(ctx, root, { create = false } = {}) {
    const prop = root === 'chat' ? 'chatCompletionSettings' : 'extensionSettings';
    if (!isPlainObject(ctx?.[prop])) {
        if (!create || !ctx) return null;
        ctx[prop] = {};
    }
    return ctx[prop];
}

function cloneValue(value) {
    if (value === undefined) return undefined;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return undefined;
    }
}

/** 读取单个路径：返回 `{ exists, value }`（value 为深拷贝）。 */
export function readSettingPath(ctx, path) {
    const parsed = parsePath(path);
    if (!parsed) return { exists: false };
    let cur = rootObject(ctx, parsed.root);
    for (let i = 0; i < parsed.keys.length; i++) {
        if (!isPlainObject(cur) || !Object.hasOwn(cur, parsed.keys[i])) return { exists: false };
        cur = cur[parsed.keys[i]];
    }
    if (cur === undefined) return { exists: false };
    return { exists: true, value: cloneValue(cur) };
}

/** 写入单个路径；`state.exists === false` 时删除该键。 */
export function writeSettingPath(ctx, path, state) {
    const parsed = parsePath(path);
    if (!parsed) return false;
    const shouldExist = Boolean(state?.exists);
    let cur = rootObject(ctx, parsed.root, { create: shouldExist });
    if (!cur) return !shouldExist;
    const last = parsed.keys[parsed.keys.length - 1];
    for (const key of parsed.keys.slice(0, -1)) {
        if (!isPlainObject(cur[key])) {
            if (!shouldExist) return true;
            cur[key] = {};
        }
        cur = cur[key];
    }
    if (shouldExist) {
        cur[last] = cloneValue(state.value);
    } else {
        delete cur[last];
    }
    return true;
}

export function sameSettingState(a, b) {
    const ea = Boolean(a?.exists);
    const eb = Boolean(b?.exists);
    if (ea !== eb) return false;
    if (!ea) return true;
    return JSON.stringify(a.value) === JSON.stringify(b.value);
}

/** 批量捕获路径当前值，返回可序列化的 `{ [path]: { exists, value } }`。 */
export function captureSettingPaths(ctx, paths) {
    const out = {};
    for (const path of paths || []) {
        const state = readSettingPath(ctx, path);
        if (state.exists && JSON.stringify(state.value ?? null).length > MAX_VALUE_CHARS) {
            // 超大的值（如自定义记忆结构）不进改动记录，避免撑爆存储；奶人版动作不会改写这类大值
            out[path] = { exists: true, skipped: true };
            continue;
        }
        out[path] = state;
    }
    return out;
}

/** 对比前后两次捕获，只保留真正变化的路径（用于改动记录与撤回）。 */
export function diffSettingCaptures(before, after) {
    const changes = [];
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const path of keys) {
        const b = before?.[path] || { exists: false };
        const a = after?.[path] || { exists: false };
        if (b.skipped || a.skipped) continue;
        if (!sameSettingState(b, a)) {
            changes.push({ path, before: b, after: a });
        }
    }
    return changes;
}

/**
 * 按记录写回「改前值」。`force = false` 时，若某路径在应用之后又被改过（当前值 ≠ 改后值），保留用户后来的修改并计入 skipped。
 * @returns {{ restored: number, skipped: string[] }}
 */
export function revertSettingChanges(ctx, changes, { force = false } = {}) {
    let restored = 0;
    const skipped = [];
    for (const change of [...(changes || [])].reverse()) {
        if (!change?.path) continue;
        const current = readSettingPath(ctx, change.path);
        if (!force && !sameSettingState(current, change.after)) {
            skipped.push(change.path);
            continue;
        }
        if (writeSettingPath(ctx, change.path, change.before)) restored++;
    }
    return { restored, skipped };
}

/** 把整组捕获值写回（按角色卡切换方案时使用）。 */
export function applySettingCapture(ctx, capture) {
    let written = 0;
    for (const [path, state] of Object.entries(capture || {})) {
        if (!state || state.skipped) continue;
        const current = readSettingPath(ctx, path);
        if (sameSettingState(current, state)) continue;
        if (writeSettingPath(ctx, path, state)) written++;
    }
    return written;
}

/** 写回设置后同步各扩展抽屉里的原生控件，保证界面与内存一致。 */
export function syncModuleDomControls(ctx) {
    const ext = ctx?.extensionSettings || {};
    syncCheckboxEl('memory_graph_drawer_enabled', Boolean(ext.memory_graph?.enabled));
    syncCheckboxEl('orchestrator_drawer_enabled', Boolean(ext.orchestrator?.enabled));
    syncCheckboxEl('search_tools_enabled', Boolean(ext.search_tools?.enabled));
    syncCheckboxEl('search_tools_pre_request_enabled', Boolean(ext.search_tools?.preRequestEnabled));
    if (ext.search_tools?.provider) {
        syncSelectEl('search_tools_provider', String(ext.search_tools.provider));
    }
    syncCheckboxEl('sd_illustration_enabled', Boolean(ext.sd?.illustration?.enabled));
    syncCheckboxEl('sd_illustration_auto_generate', Boolean(ext.sd?.illustration?.autoGenerate));
    syncCheckboxEl('sd_interactive_mode', Boolean(ext.sd?.interactive_mode));
    syncCheckboxEl('sd_function_tool', Boolean(ext.sd?.function_tool));
    if (typeof ctx?.chatCompletionSettings?.function_calling === 'boolean') {
        syncCheckboxEl('openai_function_calling', ctx.chatCompletionSettings.function_calling);
    }
    try {
        globalThis.dispatchEvent?.(new CustomEvent('memory-lens:tagfilter'));
    } catch { /* ignore in non-browser envs */ }
}

function typeOfValue(v) {
    if (Array.isArray(v)) return 'array';
    if (v === null) return 'null';
    return typeof v;
}

const MODULE_EXTENSION_IDS = Object.freeze({
    memory: 'memory-graph',
    search_tools: 'search-tools',
    sd: 'stable-diffusion',
    orch: 'orchestrator',
});

/**
 * 方案失效自检：逐模块核对依赖路径是否真实存在且类型匹配。
 * - `optional` 类型标记允许路径尚未写入（如第三方预设未含 `function_calling`），只要求根对象可读且已存在时类型匹配；
 * - 若扩展明确被用户在 `disabledExtensions` 禁用，返回 `disabled: true` 避免误报成「需要更新」；
 * - 画图扩展的 `sd.illustration` 为异步加载写入：当 `ext.sd` 核心字段正常且 `illustration` 尚未初始化完成时暂不误判为过期。
 * @returns {Record<string, { ok: boolean, missing: string[], disabled?: boolean }>}
 */
export function checkModuleSettingShapes(ctx, shapes = MODULE_REQUIRED_SHAPES) {
    const disabledList = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
        ? ctx.extensionSettings.disabledExtensions
        : [];
    const out = {};
    for (const [moduleId, reqs] of Object.entries(shapes)) {
        const extId = MODULE_EXTENSION_IDS[moduleId];
        if (extId && disabledList.includes(extId)) {
            out[moduleId] = { ok: false, missing: [], disabled: true };
            continue;
        }
        const sdIllusPending = moduleId === 'sd'
            && isPlainObject(ctx?.extensionSettings?.sd)
            && !Object.hasOwn(ctx.extensionSettings.sd, 'illustration')
            && typeof ctx.extensionSettings.sd.interactive_mode === 'boolean'
            && typeof ctx.extensionSettings.sd.function_tool === 'boolean';
        const missing = [];
        for (const [path, typeSpec] of reqs) {
            if (sdIllusPending && path.startsWith('ext:sd.illustration.')) {
                continue;
            }
            const allowed = String(typeSpec).split('|');
            const isOptional = allowed.includes('optional');
            const state = readSettingPath(ctx, path);
            if (!state.exists) {
                if (isOptional) {
                    const parsed = parsePath(path);
                    if (parsed && isPlainObject(rootObject(ctx, parsed.root))) continue;
                }
                missing.push(path.replace(/^(ext|chat):/, ''));
                continue;
            }
            if (!allowed.includes(typeOfValue(state.value))) {
                missing.push(path.replace(/^(ext|chat):/, ''));
            }
        }
        out[moduleId] = { ok: missing.length === 0, missing };
    }
    return out;
}

/**
 * 汇总自检结果：模块卡与方案卡各自是否可用。方案只要求它「打开」的模块路径齐全（关闭别的模块不依赖额外字段）。
 * @returns {{ modules: Record<string, { ok: boolean, missing: string[], disabled?: boolean }>, bundles: Record<string, { ok: boolean, missing: string[], disabled?: boolean }> }}
 */
export function checkSimpleSetupHealth(ctx) {
    const modules = checkModuleSettingShapes(ctx);
    const bundles = {};
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        const missing = [];
        let disabled = false;
        for (const moduleId of bundle.onModules || []) {
            if (modules[moduleId]?.disabled) disabled = true;
            missing.push(...(modules[moduleId]?.missing || []));
        }
        bundles[bundle.id] = {
            ok: !disabled && missing.length === 0,
            missing: [...new Set(missing)],
            ...(disabled ? { disabled: true } : {}),
        };
    }
    return { modules, bundles };
}
