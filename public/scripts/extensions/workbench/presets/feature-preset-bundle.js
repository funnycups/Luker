// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Luker 功能预设（OpenAI 预设）随包导出与安全入库共享引擎：
//   - 供 presets/preset-pack.js（首页整包/单模块分享）与 model/config-backups.js（备份导出）共用；
//   - 仅收集后台功能实际引用的自定义 OpenAI 预设，绝不打包当前主聊天预设，也无需打包官方内置预设本体；
//   - 导出前按需水合并物理剥离一切连接、端点与密钥字段；导入时严格 select: false 绝不切主聊天预设，撞名自动避让。

import {
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
} from '../../../lib/builtin-presets.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../../lib/openai-preset-fields.js';
import {
    PRESET_REF_MAX_LEN,
    isCustomOpenAIPresetRef,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../../lens-shared/model/preset-refs.js';

export { isCustomOpenAIPresetRef, remapPresetRef, sanitizeFeaturePresetRef };

export const FEATURE_PRESET_BUNDLE_LIMITS = Object.freeze({
    maxPresets: 12,
    maxEntryBytes: 512 * 1024,
    maxNameLen: PRESET_REF_MAX_LEN,
});

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WALK_DEPTH = 32;

function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto === null || proto === Object.prototype) return true;
    // 兼容 jsdom / iframe 等跨 realm 的 structuredClone() 普通对象，同时严格排除自定义类与内置实例
    return Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(v) === '[object Object]';
}

function byteLengthUtf8(text) {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(String(text ?? '')).length;
    }
    return String(text ?? '').length * 2;
}

function hasUnsafeKeys(val, depth = 0, seen = new WeakSet()) {
    if (depth > MAX_WALK_DEPTH) return true;
    if (!val || typeof val !== 'object') return false;
    if (seen.has(val)) return false;
    seen.add(val);
    if (Array.isArray(val)) {
        return val.some(item => hasUnsafeKeys(item, depth + 1, seen));
    }
    for (const key of Object.keys(val)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
        if (hasUnsafeKeys(val[key], depth + 1, seen)) return true;
    }
    return false;
}


/** 清洗单个 OpenAI 预设本体：拦截原型污染与未水合空壳，并剥离一切连接/端点/密钥字段。 */
export function sanitizeFeaturePresetBody(rawBody, fallbackName = '') {
    if (!isPlainObject(rawBody)) return null;
    if (rawBody._summary === true) return null;
    if (hasUnsafeKeys(rawBody)) return null;
    let cloned;
    try {
        cloned = JSON.parse(JSON.stringify(rawBody));
    } catch {
        return null;
    }
    if (!isPlainObject(cloned) || hasUnsafeKeys(cloned)) return null;
    const cleaned = stripOpenAIConnectionFieldsFromPreset(cloned);
    if (!isPlainObject(cleaned)) return null;
    // 回写为当前 realm 的普通对象，确保跨模块严格 isPlainObject 校验一致通过
    const localCopy = { ...cleaned };
    if (fallbackName) {
        localCopy.name = String(fallbackName).trim();
    }
    return localCopy;
}

/**
 * 强校验随包附带的 `featurePresets` 映射（`{ [presetName]: presetBody }`）。
 * 返回规范清洗后的干净映射，超限或含非法结构时返回明确错误。
 */
export function validateFeaturePresetsMap(rawMap, {
    maxPresets = FEATURE_PRESET_BUNDLE_LIMITS.maxPresets,
    maxEntryBytes = FEATURE_PRESET_BUNDLE_LIMITS.maxEntryBytes,
} = {}) {
    if (rawMap === undefined || rawMap === null) {
        return { ok: true, map: {}, count: 0 };
    }
    if (!isPlainObject(rawMap) || hasUnsafeKeys(rawMap)) {
        return { ok: false, error: 'Invalid featurePresets map.' };
    }
    const entries = Object.entries(rawMap);
    if (entries.length > maxPresets) {
        return { ok: false, error: `Too many bundled feature presets (max ${maxPresets}).` };
    }
    const cleanMap = {};
    const seenLower = new Set();
    for (const [rawKey, rawVal] of entries) {
        const name = String(rawKey ?? '').trim();
        if (!isCustomOpenAIPresetRef(name) || PROTOTYPE_POLLUTION_KEYS.has(name)) {
            return { ok: false, error: `Invalid bundled preset name: "${name}"` };
        }
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;
        const cleaned = sanitizeFeaturePresetBody(rawVal, name);
        if (!cleaned) {
            return { ok: false, error: `Invalid bundled preset body for "${name}".` };
        }
        const bytes = byteLengthUtf8(JSON.stringify(cleaned));
        if (bytes > maxEntryBytes) {
            return { ok: false, error: `Bundled preset "${name}" exceeds size limit.` };
        }
        seenLower.add(lower);
        cleanMap[name] = cleaned;
    }
    return { ok: true, map: cleanMap, count: Object.keys(cleanMap).length };
}


/**
 * 收集当前 Luker 上下文中，指定后台功能实际引用的自定义 OpenAI 预设名清单。
 * 绝不收集当前主聊天预设，也自动跳过官方内置预设（luker:builtin:*）。
 *
 * @param {object | null} ctx
 * @param {{
 *   includeGlobal?: boolean,
 *   modules?: string[],
 *   orchPresetEntry?: object | null,
 * }} [options]
 * @returns {string[]}
 */


function resolveCanonicalLibraryName(manager, name) {
    const target = String(name ?? '').trim();
    if (!target || !manager) return '';
    if (typeof manager.resolvePresetName === 'function') {
        try {
            const resolved = String(manager.resolvePresetName(target) || '').trim();
            if (resolved) return resolved;
        } catch { /* ignore */ }
    }
    const all = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    if (Array.isArray(all)) {
        const lower = target.toLowerCase();
        const hit = all.find(n => String(n ?? '').trim().toLowerCase() === lower);
        if (hit) return String(hit).trim();
    }
    return target;
}

/** 同步读取内存中已水合的 OpenAI 预设本体（已剥离连接与密钥）；未水合或不存在则返回 null。 */
export function readOpenAIPresetBodySync(ctx, name) {
    if (!isCustomOpenAIPresetRef(name)) return null;
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager) return null;
    const canonical = resolveCanonicalLibraryName(manager, name);
    let raw = null;
    try {
        if (typeof manager.getStoredPreset === 'function') {
            raw = manager.getStoredPreset(canonical);
        }
    } catch { /* ignore */ }
    if (!raw) {
        try {
            if (typeof manager.getCompletionPresetByName === 'function') {
                raw = manager.getCompletionPresetByName(canonical);
            }
        } catch { /* ignore */ }
    }
    return sanitizeFeaturePresetBody(raw, canonical);
}

/** 同步收集内存中已就绪的 OpenAI 功能预设映射（用于兼容同步导出接口）。 */
export function buildFeaturePresetsMapSync(ctx, names = [], preloaded = null) {
    const out = {};
    const seenLower = new Set();
    const preloadByLower = new Map();
    if (isPlainObject(preloaded)) {
        for (const [k, v] of Object.entries(preloaded)) {
            if (isCustomOpenAIPresetRef(k)) {
                preloadByLower.set(k.trim().toLowerCase(), { name: k.trim(), body: v });
            }
        }
    }
    for (const rawName of names) {
        if (Object.keys(out).length >= FEATURE_PRESET_BUNDLE_LIMITS.maxPresets) break;
        const name = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) continue;
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;

        let body = null;
        let finalName = name;
        const pre = preloadByLower.get(lower);
        if (pre) {
            finalName = pre.name;
            body = sanitizeFeaturePresetBody(pre.body, finalName);
        } else {
            body = readOpenAIPresetBodySync(ctx, name);
        }
        if (!body) continue;
        if (byteLengthUtf8(JSON.stringify(body)) > FEATURE_PRESET_BUNDLE_LIMITS.maxEntryBytes) continue;
        seenLower.add(lower);
        out[finalName] = body;
    }
    return out;
}

/** 异步按需水合并收集指定功能预设的完整干净本体（彻底避开 Luker 2.9+ 未水合空壳）。 */
export async function hydrateFeaturePresetsFromContext(ctx, names = []) {
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager || !Array.isArray(names) || names.length === 0) return {};
    const out = {};
    const seenLower = new Set();
    for (const rawName of names) {
        if (Object.keys(out).length >= FEATURE_PRESET_BUNDLE_LIMITS.maxPresets) break;
        const name = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) continue;
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;

        const canonical = resolveCanonicalLibraryName(manager, name);
        let raw = null;
        if (typeof manager.ensurePresetHydrated === 'function') {
            try {
                raw = await manager.ensurePresetHydrated(canonical);
            } catch { /* ignore */ }
        }
        if (!raw || raw._summary === true) {
            raw = readOpenAIPresetBodySync(ctx, canonical);
        }
        const cleaned = sanitizeFeaturePresetBody(raw, canonical);
        if (!cleaned) continue;
        if (byteLengthUtf8(JSON.stringify(cleaned)) > FEATURE_PRESET_BUNDLE_LIMITS.maxEntryBytes) continue;
        seenLower.add(lower);
        out[canonical] = cleaned;
    }
    return out;
}

function stableNormalize(val) {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(stableNormalize);
    const out = {};
    for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) out[k] = stableNormalize(val[k]);
    }
    return out;
}

function presetContentSignature(cleanedBody) {
    if (!isPlainObject(cleanedBody)) return '';
    const copy = { ...cleanedBody };
    delete copy.name;
    return JSON.stringify(stableNormalize(copy));
}

function pickUniqueImportedName(baseName, existingNamesLower) {
    const first = `${baseName} (imported)`;
    if (!existingNamesLower.has(first.toLowerCase())) return first;
    for (let i = 2; i < 100; i++) {
        const cand = `${baseName} (imported ${i})`;
        if (!existingNamesLower.has(cand.toLowerCase())) return cand;
    }
    return `${baseName} (${Date.now().toString(36)})`;
}

/**
 * 将随包附带的 `featurePresets` 安全写入当前用户的 OpenAI 预设库：
 *   - 严格传 `{ select: false }`，绝不切换或改动当前主聊天预设；
 *   - 同名且内容一致时直接复用，不造冗余副本；
 *   - 同名但内容不同时自动改名（`原名 (imported)`），绝不静默覆盖用户已有预设，并返回 `nameMap` 供调用方重映射引用。
 *
 * @param {object | null} ctx
 * @param {Record<string, object> | null | undefined} featurePresetsMap
 * @returns {Promise<{ installed: string[], reused: string[], renamed: Record<string, string>, nameMap: Record<string, string> }>}
 */
export async function installBundledFeaturePresets(ctx, featurePresetsMap) {
    const result = { installed: [], reused: [], renamed: {}, nameMap: {} };
    if (!isPlainObject(featurePresetsMap) || Object.keys(featurePresetsMap).length === 0) {
        return result;
    }
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager || typeof manager.savePreset !== 'function') {
        return result;
    }

    const existingList = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    const existingByLower = new Map();
    if (Array.isArray(existingList)) {
        for (const n of existingList) {
            const trimmed = String(n ?? '').trim();
            if (trimmed) existingByLower.set(trimmed.toLowerCase(), trimmed);
        }
    }

    for (const [rawName, rawBody] of Object.entries(featurePresetsMap)) {
        const origName = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(origName)) continue;
        const cleanIncoming = sanitizeFeaturePresetBody(rawBody, origName);
        if (!cleanIncoming) continue;

        const existingName = existingByLower.get(origName.toLowerCase()) || '';
        if (!existingName) {
            await manager.savePreset(origName, cleanIncoming, { select: false });
            existingByLower.set(origName.toLowerCase(), origName);
            result.installed.push(origName);
            result.nameMap[origName] = origName;
            continue;
        }

        // 同名已存在：对比清洗后内容指纹，相同直接复用，不同则自动避让改名（绝不覆盖用户原预设）
        let existingBody = null;
        if (typeof manager.ensurePresetHydrated === 'function') {
            try {
                existingBody = await manager.ensurePresetHydrated(existingName);
            } catch { /* ignore */ }
        }
        if (!existingBody || existingBody._summary === true) {
            existingBody = readOpenAIPresetBodySync(ctx, existingName);
        }
        const cleanExisting = sanitizeFeaturePresetBody(existingBody, existingName);
        if (cleanExisting && presetContentSignature(cleanExisting) === presetContentSignature(cleanIncoming)) {
            result.reused.push(existingName);
            result.nameMap[origName] = existingName;
            continue;
        }

        const uniqueName = pickUniqueImportedName(origName, existingByLower);
        const renamedBody = { ...cleanIncoming, name: uniqueName };
        await manager.savePreset(uniqueName, renamedBody, { select: false });
        existingByLower.set(uniqueName.toLowerCase(), uniqueName);
        result.installed.push(uniqueName);
        result.renamed[origName] = uniqueName;
        result.nameMap[origName] = uniqueName;
    }

    return result;
}


/** 判断某预设引用是否可以安全写入模块配置（空值、内置引用、或真实存在于 OpenAI 预设库中）。 */
export function isApplicableFeaturePresetRef(ctx, rawName) {
    const name = String(rawName ?? '').trim();
    if (!name) return true;
    if (isAnyBuiltinPresetRefSyntax(name)) return true;
    if (isCurrentPresetSentinel(name)) return false;
    const manager = ctx?.getPresetManager?.('openai');
    const all = typeof manager?.getAllPresets === 'function' ? manager.getAllPresets() : null;
    if (!Array.isArray(all)) return false;
    const lower = name.toLowerCase();
    return all.some(n => String(n ?? '').trim().toLowerCase() === lower);
}

