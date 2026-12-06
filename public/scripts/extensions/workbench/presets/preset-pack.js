// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// Luker 奶人版预设包统一协议与强校验引擎（v1）
// ============================================================================
//
// 规范定位：
//   - 唯一格式标识：format = "luker-preset-pack"，schemaVersion = 1
//   - 合法类型：bundle（总体整包）+ 各扩展在 registerSettings 的 hooks.presetPack 里声明的单模块类型
//     （内置：memory 记忆图 / orchestrator 编排 / search 联网搜索 / image 画图画室）。
//   - 每个单模块的白名单校验、导出、写回都由对应扩展的 hooks.presetPack 负责；本文件只负责
//     外壳（meta、整包、功能预设附带、自定义预设包存取），不知道任何扩展的设置键。
//   - 铁律红线：双道白名单 + 递归敏感键剥离，严禁导出或导入任何 API Key、连接配置名、私有凭据与聊天记录。

import {
    buildFeaturePresetsMapSync,
    hydrateFeaturePresetsFromContext,
    installBundledFeaturePresets,
    isApplicableFeaturePresetRef,
    validateFeaturePresetsMap,
} from './feature-preset-bundle.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { createPresetRefCollector, remapPresetRef, sanitizeFeaturePresetRef } from '../../../lens-shared/model/preset-refs.js';
import { byteLengthUtf8, isPlainObject, slugifyId, trimStr } from '../../../lens-shared/model/pack-utils.js';
import { readMaster, resolveText, writeMaster } from '../../../lens-shared/settings-schema/core.js';
import { defaultRegistry } from '../registry.js';

export const PRESET_PACK_FORMAT = 'luker-preset-pack';
export const PRESET_PACK_SCHEMA_VERSION = 1;

/** 已注册且声明了 hooks.presetPack 的扩展（按显示顺序）。 */
function packDefs(registry = null) {
    return (registry || defaultRegistry).getSettingsDefs({ withHook: 'presetPack' });
}

function packDefOf(kind, registry = null) {
    return packDefs(registry).find(def => def.hooks.presetPack.kind === kind) || null;
}

/** 当前可用的单模块类型。 */
export function listModulePackKinds(registry = null) {
    return packDefs(registry).map(def => def.hooks.presetPack.kind);
}

/** 各单模块类型当前是否开启（用于导出整包时默认勾选）。 */
export function listModulePackFeatures(registry = null) {
    return packDefs(registry).map(def => ({ kind: def.hooks.presetPack.kind, enabled: readFeature(def) }));
}

/** 当前可用的全部预设包类型（bundle + 单模块类型）。 */
export function listPresetPackKinds(registry = null) {
    return ['bundle', ...listModulePackKinds(registry)];
}

/** 预设包类型的显示名。 */
export function presetPackKindLabel(kind, registry = null) {
    if (kind === 'bundle') return resolveText('Full bundle');
    const def = packDefOf(kind, registry);
    return def ? resolveText(def.hooks.presetPack.label || def.quickTiers?.label || def.title) : String(kind || '');
}

export const PRESET_PACK_LIMITS = Object.freeze({
    maxFileBytes: 2 * 1024 * 1024,
    maxNameLen: 40,
    maxAuthorLen: 24,
    maxDescLen: 160,
    maxTags: 6,
    maxTagLen: 16,
    maxCustomPacks: 40,
});

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CUSTOM_PACKS_CHANGED_EVENT = 'luker:preset-packs-changed';

// ---------------------------------------------------------------------------
// 内部通用工具
// ---------------------------------------------------------------------------


function generatePackId(kind, name) {
    const rand = Math.random().toString(36).slice(2, 7);
    const ts = Date.now().toString(36);
    const slug = slugifyId(name, kind || 'pack').replace(/[^\w-]/g, '').slice(0, 14) || kind || 'pack';
    return `${kind}-${slug}-${ts}${rand}`;
}

/**
 * 深度检查是否存在原型链污染键（使用 Object.keys 仅枚举自有键，并显式检测 JSON 解析后的 __proto__）。
 */
function hasPrototypePollution(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
        return value.some(item => hasPrototypePollution(item, seen));
    }
    for (const key of Object.keys(value)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
        if (hasPrototypePollution(value[key], seen)) return true;
    }
    return false;
}


function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

function resolveCtx(ctx = null) {
    return ctx || globalThis.Luker?.getContext?.() || null;
}

// ---------------------------------------------------------------------------
// Meta 与各模块 Payload 的严格白名单校验器
// ---------------------------------------------------------------------------

function normalizeMeta(rawMeta, kind, errors) {
    if (!isPlainObject(rawMeta)) {
        errors.push({ code: 'invalid_meta', path: 'meta', message: '缺少预设说明信息（meta 必须是对象）。' });
        return null;
    }
    const name = trimStr(rawMeta.name, PRESET_PACK_LIMITS.maxNameLen);
    if (!name) {
        errors.push({ code: 'missing_name', path: 'meta.name', message: '缺少预设名称（meta.name 不能为空）。' });
        return null;
    }
    const idRaw = trimStr(rawMeta.id, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    const id = idRaw || generatePackId(kind, name);
    const author = trimStr(rawMeta.author, PRESET_PACK_LIMITS.maxAuthorLen);
    const description = trimStr(rawMeta.description, PRESET_PACK_LIMITS.maxDescLen);

    const tags = [];
    const seenTag = new Set();
    if (Array.isArray(rawMeta.tags)) {
        for (const item of rawMeta.tags) {
            const t = trimStr(item, PRESET_PACK_LIMITS.maxTagLen);
            if (!t) continue;
            const k = t.toLowerCase();
            if (seenTag.has(k)) continue;
            seenTag.add(k);
            tags.push(t);
            if (tags.length >= PRESET_PACK_LIMITS.maxTags) break;
        }
    }

    let createdAt = trimStr(rawMeta.createdAt, 40);
    if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
        createdAt = new Date().toISOString();
    }

    return { id, name, author, description, tags, createdAt };
}

function validateModulePayload(kind, raw, path, errors, warnings, stripped, registry) {
    const def = packDefOf(kind, registry);
    if (!def) {
        errors.push({ code: 'unknown_kind', path, message: `当前没有安装或启用「${kind}」对应的扩展，无法导入这部分配置。` });
        return null;
    }
    try {
        const out = def.hooks.presetPack.validate(raw, { path, errors, warnings, stripped });
        return out && errors.length === 0 ? out : null;
    } catch (err) {
        errors.push({ code: 'invalid_payload', path, message: String(err?.message || err) });
        return null;
    }
}

function validateBundlePayload(raw, path, errors, warnings, stripped, registry) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '总体预设包（payload）必须是对象。' });
        return null;
    }
    if (!isPlainObject(raw.modules)) {
        errors.push({ code: 'missing_modules', path: `${path}.modules`, message: '总体预设包缺少 modules 字段。' });
        return null;
    }
    const kinds = listModulePackKinds(registry);
    const modules = {};
    for (const [modKind, modRaw] of Object.entries(raw.modules)) {
        if (modRaw === undefined || modRaw === null) continue;
        if (!kinds.includes(modKind)) {
            warnings.push(`已跳过「${modKind}」部分：当前没有安装或启用对应的扩展。`);
            continue;
        }
        const validated = validateModulePayload(modKind, modRaw, `${path}.modules.${modKind}`, errors, warnings, stripped, registry);
        if (!validated) return null;
        modules[modKind] = validated;
    }
    const features = {};
    if (isPlainObject(raw.features)) {
        for (const modKind of kinds) {
            if (typeof raw.features[modKind] === 'boolean') {
                features[modKind] = raw.features[modKind];
            }
        }
    }
    if (Object.keys(modules).length === 0 && Object.keys(features).length === 0) {
        errors.push({ code: 'empty_bundle', path: `${path}.modules`, message: '总体预设包至少需要包含 1 个模块配置或开关。' });
        return null;
    }
    const out = { features, modules };
    const auxPreset = sanitizeFeaturePresetRef(raw.auxiliaryPreset);
    if (auxPreset) out.auxiliaryPreset = auxPreset;
    const wbPreset = sanitizeFeaturePresetRef(raw.workbenchPreset);
    if (wbPreset) out.workbenchPreset = wbPreset;
    return out;
}

/** 生成用于导入预览弹窗展示的大白话人类可读摘要。 */
export function summarizePresetPack(pack, registry = null) {
    const items = [];
    const describe = (kind, payload) => {
        const def = packDefOf(kind, registry);
        if (!def) return presetPackKindLabel(kind, registry);
        try {
            return resolveText(() => def.hooks.presetPack.describe(payload)) || presetPackKindLabel(kind, registry);
        } catch {
            return presetPackKindLabel(kind, registry);
        }
    };
    if (pack.kind === 'bundle') {
        const mods = pack.payload?.modules || {};
        const feats = pack.payload?.features || {};
        for (const kind of listModulePackKinds(registry)) {
            if (mods[kind]) items.push({ kind, text: describe(kind, mods[kind]) });
            else if (typeof feats[kind] === 'boolean') {
                items.push({ kind, text: `${feats[kind] ? '开启' : '关闭'}${presetPackKindLabel(kind, registry)}` });
            }
        }
    } else {
        items.push({ kind: pack.kind, text: describe(pack.kind, pack.payload) });
    }

    const fpNames = isPlainObject(pack.featurePresets) ? Object.keys(pack.featurePresets) : [];
    if (fpNames.length > 0) {
        const preview = fpNames.slice(0, 3).join('、') + (fpNames.length > 3 ? ` 等 ${fpNames.length} 个` : '');
        items.push({
            kind: 'feature-presets',
            text: `附带 ${fpNames.length} 个功能预设：${preview}（仅入库，不改主聊天预设）`,
        });
    }

    return {
        includedKinds: items.map(it => it.kind),
        items,
    };
}

/**
 * 强校验预设包（接受 JSON 字符串或已解析对象）。
 * 支持跨入口防呆：
 *   - 在单模块入口拖入 `bundle` 时，若包内含该模块，自动拆出对应单模块包并标记 `extractedFromBundle: true`；
 *   - 在 `bundle` 首页拖入单模块包时，直接合法通过并标记 `routedFromSingleKind: true`，方便归档到对应模块。
 *
 * @param {string | object} rawInput
 * @param {{ expectedKind?: string | null }} [options]
 */
export function validatePresetPack(rawInput, { expectedKind = null, registry = null } = {}) {
    const errors = [];
    const warnings = [];
    const strippedSecretKeys = [];

    let obj = rawInput;
    if (typeof rawInput === 'string') {
        const bytes = byteLengthUtf8(rawInput);
        if (bytes === 0) {
            return { ok: false, errors: [{ code: 'empty_input', path: '$', message: '文件内容为空，请选择有效的 Luker 预设 JSON 文件。' }] };
        }
        if (bytes > PRESET_PACK_LIMITS.maxFileBytes) {
            return {
                ok: false,
                errors: [{
                    code: 'file_too_large',
                    path: '$',
                    message: `文件体积过大（超过 ${Math.round(PRESET_PACK_LIMITS.maxFileBytes / 1024)}KB 上限），请确认上传的是预设包而非聊天记录。`,
                }],
            };
        }
        try {
            obj = JSON.parse(rawInput);
        } catch (err) {
            return {
                ok: false,
                errors: [{
                    code: 'invalid_json',
                    path: '$',
                    message: `JSON 格式错误：${String(err?.message || err)}`,
                }],
            };
        }
    }

    if (!isPlainObject(obj)) {
        return { ok: false, errors: [{ code: 'invalid_root', path: '$', message: '预设包根结构必须是 JSON 对象。' }] };
    }
    if (hasPrototypePollution(obj)) {
        return { ok: false, errors: [{ code: 'prototype_pollution', path: '$', message: '检测到不安全的保留键名（__proto__/constructor/prototype），已拒绝导入。' }] };
    }

    if (obj.format !== PRESET_PACK_FORMAT) {
        return {
            ok: false,
            errors: [{
                code: 'invalid_format',
                path: 'format',
                message: `文件格式标识不匹配：要求 format 为 "${PRESET_PACK_FORMAT}"。`,
            }],
        };
    }

    if (obj.schemaVersion !== PRESET_PACK_SCHEMA_VERSION) {
        return {
            ok: false,
            errors: [{
                code: 'unsupported_version',
                path: 'schemaVersion',
                message: `不支持的预设规范版本（当前支持 v${PRESET_PACK_SCHEMA_VERSION}，文件为 ${String(obj.schemaVersion)}）。`,
            }],
        };
    }

    const kind = String(obj.kind || '').trim().toLowerCase();
    const allKinds = listPresetPackKinds(registry);
    if (!allKinds.includes(kind)) {
        return {
            ok: false,
            errors: [{
                code: 'invalid_kind',
                path: 'kind',
                message: `未知的预设类型（kind）：${String(obj.kind || '(空)')}`,
            }],
        };
    }

    const meta = normalizeMeta(obj.meta, kind, errors);
    if (!meta || errors.length > 0) {
        return { ok: false, errors };
    }

    let payload = null;
    if (kind === 'bundle') {
        payload = validateBundlePayload(obj.payload, 'payload', errors, warnings, strippedSecretKeys, registry);
    } else {
        payload = validateModulePayload(kind, obj.payload, 'payload', errors, warnings, strippedSecretKeys, registry);
    }
    if (!payload || errors.length > 0) {
        return { ok: false, errors };
    }

    let featurePresets = null;
    if (obj.featurePresets !== undefined && obj.featurePresets !== null) {
        const fpCheck = validateFeaturePresetsMap(obj.featurePresets);
        if (!fpCheck.ok) {
            return {
                ok: false,
                errors: [{
                    code: 'invalid_feature_presets',
                    path: 'featurePresets',
                    message: fpCheck.error || '附带的功能预设数据无效。',
                }],
            };
        }
        if (fpCheck.count > 0) {
            featurePresets = fpCheck.map;
        }
    }

    let finalPack = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind,
        meta,
        payload,
        ...(featurePresets ? { featurePresets } : {}),
    };
    let extractedFromBundle = false;
    let routedFromSingleKind = false;

    if (expectedKind && allKinds.includes(expectedKind) && expectedKind !== kind) {
        if (expectedKind === 'bundle') {
            // 在首页总体入口拖入单模块包：放行并清晰标注真实 kind
            routedFromSingleKind = true;
        } else if (kind === 'bundle' && payload.modules?.[expectedKind]) {
            // 在单模块入口拖入总体包：自动拆出对应模块，同时筛选附带该模块引用的功能预设
            const singlePayload = payload.modules[expectedKind];
            const singleFeaturePresets = filterFeaturePresetsForSingleModule(expectedKind, singlePayload, featurePresets, registry);
            finalPack = {
                format: PRESET_PACK_FORMAT,
                schemaVersion: PRESET_PACK_SCHEMA_VERSION,
                kind: expectedKind,
                meta: {
                    ...meta,
                    id: generatePackId(expectedKind, meta.name),
                },
                payload: singlePayload,
                ...(singleFeaturePresets ? { featurePresets: singleFeaturePresets } : {}),
            };
            extractedFromBundle = true;
        } else {
            return {
                ok: false,
                errors: [{
                    code: 'kind_mismatch',
                    path: 'kind',
                    message: `这是一个「${presetPackKindLabel(kind, registry)}」预设包，不包含「${presetPackKindLabel(expectedKind, registry)}」配置，请到对应页面或奶人版首页导入。`,
                }],
            };
        }
    }

    if (strippedSecretKeys.length > 0) {
        warnings.push(`已自动剥离 ${strippedSecretKeys.length} 项敏感或本地连接字段（不会改动你的 API 配置）。`);
    }

    return {
        ok: true,
        pack: finalPack,
        summary: summarizePresetPack(finalPack, registry),
        warnings,
        strippedSecretKeys,
        extractedFromBundle,
        routedFromSingleKind,
    };
}

// ---------------------------------------------------------------------------
// 从当前宿主上下文白名单提取构建规范预设包
// ---------------------------------------------------------------------------

function modulePresetRefs(kind, payload, registry) {
    const def = packDefOf(kind, registry);
    if (!def || !isPlainObject(payload)) return [];
    const list = [];
    const add = createPresetRefCollector(list);
    if (typeof def.hooks.presetPack.presetRefs === 'function') {
        try {
            for (const name of def.hooks.presetPack.presetRefs(payload) || []) add(name);
        } catch { /* ignore */ }
    }
    return list;
}

function filterFeaturePresetsForSingleModule(modKind, modPayload, featurePresets, registry) {
    if (!isPlainObject(featurePresets)) return null;
    const needed = new Set(modulePresetRefs(modKind, modPayload, registry).map(r => r.toLowerCase()));
    if (needed.size === 0) return null;
    const filtered = {};
    for (const [k, v] of Object.entries(featurePresets)) {
        if (needed.has(k.toLowerCase())) filtered[k] = v;
    }
    return Object.keys(filtered).length > 0 ? filtered : null;
}

function collectPackFeaturePresetRefs(safeKind, payload, registry) {
    const refs = [];
    const add = createPresetRefCollector(refs);
    if (safeKind === 'bundle') {
        add(payload?.auxiliaryPreset);
        add(payload?.workbenchPreset);
        for (const [mk, mp] of Object.entries(payload?.modules || {})) {
            for (const r of modulePresetRefs(mk, mp, registry)) add(r);
        }
    } else {
        for (const r of modulePresetRefs(safeKind, payload, registry)) add(r);
    }
    return refs;
}

function extractModule(kind, stripped, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return null;
    return def.hooks.presetPack.extract(def.store, { stripped });
}

function readFeature(def) {
    if (typeof def.hooks.presetPack.readFeature === 'function') return Boolean(def.hooks.presetPack.readFeature(def.store));
    return Boolean(readMaster(def));
}

function auxiliaryPresetOf(ctx) {
    try {
        return ctx?.getExtensionApi?.('connection-manager')?.getState?.()?.auxiliaryPreset || '';
    } catch {
        return '';
    }
}

function buildPayload(liveCtx, safeKind, includeModules, stripped, registry) {
    if (safeKind !== 'bundle') return extractModule(safeKind, stripped, registry);
    const kinds = listModulePackKinds(registry);
    const picked = Array.isArray(includeModules) && includeModules.length
        ? includeModules.filter(k => kinds.includes(k))
        : kinds;
    const modules = {};
    const features = {};
    for (const modKind of picked) {
        const def = packDefOf(modKind, registry);
        modules[modKind] = def.hooks.presetPack.extract(def.store, { stripped });
        features[modKind] = readFeature(def);
    }
    const payload = { features, modules };
    const auxRef = sanitizeFeaturePresetRef(auxiliaryPresetOf(liveCtx));
    if (auxRef) payload.auxiliaryPreset = auxRef;
    const wbRef = sanitizeFeaturePresetRef(liveCtx.extensionSettings?.workbench?.ai?.default?.preset);
    if (wbRef) payload.workbenchPreset = wbRef;
    return payload;
}

/**
 * 预览导出当前配置时将自动附带的自定义 OpenAI 功能预设名列表（不含官方内置预设，也不含主聊天预设）。
 */
export function listReferencedFeaturePresetsForExport(ctx, { kind = 'bundle', includeModules = null, registry = null } = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = listPresetPackKinds(registry).includes(kind) ? kind : 'bundle';
    const payload = buildPayload(liveCtx, safeKind, includeModules, [], registry);
    return collectPackFeaturePresetRefs(safeKind, payload, registry);
}

/**
 * 从当前 Luker 上下文生成符合 v1 写死规范的脱敏预设包（同步版；若已水合或通过 `preloadedFeaturePresets` 传入则一并附带功能预设）。
 *
 * @param {object | null} ctx
 * @param {{
 *   kind: 'bundle'|'memory'|'orchestrator'|'search'|'image',
 *   meta: { name: string, author?: string, description?: string, tags?: string[], id?: string },
 *   includeModules?: string[] | null,
 *   preloadedFeaturePresets?: Record<string, object> | null,
 * }} options
 */
export function buildPresetPackFromContext(ctx, {
    kind = 'bundle',
    meta = {},
    includeModules = null,
    preloadedFeaturePresets = null,
    registry = null,
} = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = listPresetPackKinds(registry).includes(kind) ? kind : 'bundle';
    const stripped = [];
    const safeName = trimStr(meta.name, PRESET_PACK_LIMITS.maxNameLen) || '未命名预设';
    const safeMeta = {
        id: trimStr(meta.id, 64).replace(/[^a-zA-Z0-9_-]/g, '') || generatePackId(safeKind, safeName),
        name: safeName,
        author: trimStr(meta.author, PRESET_PACK_LIMITS.maxAuthorLen),
        description: trimStr(meta.description, PRESET_PACK_LIMITS.maxDescLen),
        tags: Array.isArray(meta.tags)
            ? meta.tags.map(t => trimStr(t, PRESET_PACK_LIMITS.maxTagLen)).filter(Boolean).slice(0, PRESET_PACK_LIMITS.maxTags)
            : [],
        createdAt: new Date().toISOString(),
    };

    const payload = buildPayload(liveCtx, safeKind, includeModules, stripped, registry);

    const referencedNames = collectPackFeaturePresetRefs(safeKind, payload, registry);
    const bundledFeaturePresets = buildFeaturePresetsMapSync(liveCtx, referencedNames, preloadedFeaturePresets);

    const candidate = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind: safeKind,
        meta: safeMeta,
        payload,
        ...(Object.keys(bundledFeaturePresets).length > 0 ? { featurePresets: bundledFeaturePresets } : {}),
    };
    const checked = validatePresetPack(candidate, { expectedKind: safeKind, registry });
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || '预设包生成校验失败');
    }
    return checked.pack;
}

/**
 * 异步构建预设包：先按需水合所有被引用的自定义 OpenAI 功能预设（避开 Luker 2.9+ 未水合空壳），再打包并剥离敏感连接字段。
 */
export async function buildPresetPackFromContextAsync(ctx, options = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const names = listReferencedFeaturePresetsForExport(liveCtx, options);
    const preloadedFeaturePresets = names.length > 0
        ? await hydrateFeaturePresetsFromContext(liveCtx, names)
        : null;
    return buildPresetPackFromContext(liveCtx, {
        ...options,
        preloadedFeaturePresets,
    });
}

// ---------------------------------------------------------------------------
// 将校验通过的规范预设包安全写入当前宿主（绝不修改 API 密钥/连接）
// ---------------------------------------------------------------------------

async function applyModulePayload(liveCtx, kind, payload, meta, nameMap, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return;
    const result = await def.hooks.presetPack.apply(def.store, payload, {
        meta,
        remapPresetRef: (name) => remapPresetRef(name, nameMap),
        isApplicablePresetRef: (name) => isApplicableFeaturePresetRef(liveCtx, name),
    });
    if (result && typeof result.functionCalling === 'boolean' && liveCtx.chatCompletionSettings) {
        liveCtx.chatCompletionSettings.function_calling = result.functionCalling;
        const box = typeof document !== 'undefined' ? document.getElementById('openai_function_calling') : null;
        if (box && box.type === 'checkbox' && box.checked !== result.functionCalling) {
            box.checked = result.functionCalling;
            box.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
}

async function applyFeatureFlag(kind, enabled, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return;
    if (typeof def.hooks.presetPack.writeFeature === 'function') await def.hooks.presetPack.writeFeature(def.store, enabled);
    else await writeMaster(def, enabled);
}

/**
 * 将已校验预设包应用到当前 Luker 宿主并持久化通知。
 *
 * @param {object | null} ctx
 * @param {object} pack
 * @param {{ registry?: object | null }} [options]
 */
export async function applyPresetPackToContext(ctx, pack, { registry = null } = {}) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || typeof liveCtx !== 'object') {
        throw new Error('Luker 上下文未就绪，无法应用预设包。');
    }
    const checked = validatePresetPack(pack, { registry });
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || '预设包校验失败。');
    }
    const valid = checked.pack;
    // 第一步：将随包附带的 Luker 功能预设安全入库（严格 select: false 不动主聊天预设，撞名自动避让并返回 nameMap）
    const presetInstall = await installBundledFeaturePresets(liveCtx, valid.featurePresets);
    const nameMap = presetInstall.nameMap;
    if (valid.kind === 'bundle') {
        const mods = valid.payload.modules || {};
        const feats = valid.payload.features || {};
        for (const kind of listModulePackKinds(registry)) {
            if (mods[kind]) {
                await applyModulePayload(liveCtx, kind, mods[kind], valid.meta, nameMap, registry);
                if (typeof feats[kind] === 'boolean') await applyFeatureFlag(kind, feats[kind], registry);
            } else if (typeof feats[kind] === 'boolean') {
                await applyFeatureFlag(kind, feats[kind], registry);
            }
        }

        if (valid.payload.auxiliaryPreset) {
            const mappedAux = remapPresetRef(valid.payload.auxiliaryPreset, nameMap);
            const cmApi = liveCtx.getExtensionApi?.('connection-manager');
            if (isApplicableFeaturePresetRef(liveCtx, mappedAux) && typeof cmApi?.setAuxiliaryConfig === 'function') {
                await cmApi.setAuxiliaryConfig({ presetName: mappedAux });
            }
        }
        if (valid.payload.workbenchPreset) {
            const mappedWb = remapPresetRef(valid.payload.workbenchPreset, nameMap);
            if (isApplicableFeaturePresetRef(liveCtx, mappedWb)) {
                const ext = liveCtx.extensionSettings || (liveCtx.extensionSettings = {});
                const wb = isPlainObject(ext.workbench) ? ext.workbench : (ext.workbench = {});
                const ai = isPlainObject(wb.ai) ? wb.ai : (wb.ai = {});
                const def = isPlainObject(ai.default) ? ai.default : (ai.default = {});
                def.preset = mappedWb;
            }
        }
    } else {
        await applyModulePayload(liveCtx, valid.kind, valid.payload, valid.meta, nameMap, registry);
    }

    setActiveCustomPackId(liveCtx, valid.kind, valid.meta.id, { silent: true });

    if (typeof liveCtx.saveSettings === 'function') {
        await saveSettingsChecked(liveCtx);
    } else {
        liveCtx.saveSettingsDebounced?.();
    }

    try {
        if (liveCtx.eventSource && liveCtx.eventTypes?.SETTINGS_UPDATED) {
            liveCtx.eventSource.emit?.(liveCtx.eventTypes.SETTINGS_UPDATED);
        }
    } catch { /* ignore event errors */ }

    (registry || defaultRegistry).notify?.();
    dispatchCustomPacksChanged();
    return valid;
}

// ---------------------------------------------------------------------------
// 社区 / 自定义预设包本地持久化存取（extensionSettings.workbench.customPacks）
// ---------------------------------------------------------------------------

function dispatchCustomPacksChanged() {
    try {
        globalThis.dispatchEvent?.(new CustomEvent(CUSTOM_PACKS_CHANGED_EVENT));
    } catch { /* ignore */ }
}

export const PRESET_PACKS_CHANGED_EVENT = CUSTOM_PACKS_CHANGED_EVENT;

/** 列出用户已导入保存的自定义预设包（传 kind 可按类型过滤）。 */
export function listCustomPresetPacks(ctx, kind = null) {
    const liveCtx = resolveCtx(ctx);
    const list = liveCtx?.extensionSettings?.workbench?.customPacks;
    if (!Array.isArray(list)) return [];
    const safe = list.filter(item => isPlainObject(item) && item.format === PRESET_PACK_FORMAT && isPlainObject(item.meta));
    return kind ? safe.filter(item => item.kind === kind) : safe;
}

/** 保存或更新一个已校验自定义预设包到列表头部并持久化。 */
export function saveCustomPresetPack(ctx, pack) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || typeof liveCtx !== 'object') {
        throw new Error('Luker 上下文未就绪，无法保存预设包。');
    }
    const checked = validatePresetPack(pack);
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || '预设包格式无效，无法保存。');
    }
    const valid = checked.pack;
    const ext = ensureObj(liveCtx, 'extensionSettings');
    const wb = ensureObj(ext, 'workbench');
    const prev = Array.isArray(wb.customPacks) ? wb.customPacks.filter(item => item?.meta?.id !== valid.meta.id) : [];
    const next = [valid, ...prev].slice(0, PRESET_PACK_LIMITS.maxCustomPacks);
    wb.customPacks = next;
    liveCtx.saveSettingsDebounced?.();
    defaultRegistry.notify();
    dispatchCustomPacksChanged();
    return valid;
}

/** 删除指定 ID 的自定义预设包（永不触碰内置预制）。 */
export function deleteCustomPresetPack(ctx, packId) {
    const liveCtx = resolveCtx(ctx);
    const id = String(packId || '').trim();
    if (!liveCtx || !id) return false;
    const wb = liveCtx.extensionSettings?.workbench;
    if (!wb || !Array.isArray(wb.customPacks)) return false;
    const before = wb.customPacks.length;
    wb.customPacks = wb.customPacks.filter(item => item?.meta?.id !== id);
    if (wb.customPacks.length === before) return false;
    if (isPlainObject(wb.activeCustomPacks)) {
        for (const [k, v] of Object.entries(wb.activeCustomPacks)) {
            if (v === id) delete wb.activeCustomPacks[k];
        }
    }
    liveCtx.saveSettingsDebounced?.();
    defaultRegistry.notify();
    dispatchCustomPacksChanged();
    return true;
}

export function getActiveCustomPackId(ctx, kind) {
    const liveCtx = resolveCtx(ctx);
    return String(liveCtx?.extensionSettings?.workbench?.activeCustomPacks?.[kind] || '').trim();
}

export function setActiveCustomPackId(ctx, kind, packId, { silent = false } = {}) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || !kind) return;
    const wb = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'workbench');
    const map = ensureObj(wb, 'activeCustomPacks');
    if (packId) map[kind] = String(packId);
    else delete map[kind];
    if (!silent) {
        liveCtx.saveSettingsDebounced?.();
        dispatchCustomPacksChanged();
    }
}

/** 生成统一规范的导出文件名，如 `luker-记忆图-古风推理.json`。 */
export function buildPresetPackFilename(pack) {
    const prefix = String(presetPackKindLabel(pack?.kind) || '预设').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 16) || '预设';
    const safeTitle = String(pack?.meta?.name || '未命名')
        .replace(/[\\/:*?"<>|\s]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || '未命名';
    return `luker-${prefix}-${safeTitle}.json`;
}

/** 序列化为标准可读 JSON 文本。 */
export function serializePresetPack(pack) {
    return `${JSON.stringify(pack, null, 2)}\n`;
}
