// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generic, extension-agnostic helpers for exporting and restoring settings
// objects safely: secret / private-endpoint stripping, prototype-pollution
// checks, and in-place restore that keeps runtime object references and the
// host's local secrets. Used by the Workbench backup engine and by extensions
// implementing `hooks.backup` / `hooks.presetPack`.

const MAX_PARSE_DEPTH = 32;
const MAX_CLONE_DEPTH = 24;
const MAX_ARRAY_ITEMS = 2000;
const MAX_STRING_CHARS = 200000;

export const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 单聊级覆写与运行态元数据键：全局备份严禁跨聊天捕获、导出或覆盖。 */
const SCOPED_OVERRIDE_KEYS = new Set(['chatOverrides', 'chat_metadata']);

/**
 * 敏感凭据、私有/内网服务地址与自定义请求头匹配规则：
 * - 覆盖带前后缀的 api_key / apiKey / private_key / secret / password / token / cookie / bearer / authorization / webhook / credential / auth
 * - 覆盖 *_url / baseUrl / apiUrl / customUrl / webhookUrl 及 headers / customHeaders
 * - 精确边界设计确保不误伤 keywords / primaryKeyColumns / author / max_tokens 等正常业务键
 */
const SECRET_KEY_RE = new RegExp([
    '(?:api|private|secret|access|client)[_-]?key',
    '(?:^|[_-])(?:secret|password|cookie|bearer|authorization|webhook|credential|auth)(?:$|[_-])',
    '(?:secret|password|cookie|bearer|authorization|webhook|credential|auth)(?:Id|Key|Url|Token|Header)?$',
    '^(?:secret|password|cookie|bearer|authorization|webhook|credential)',
    '(?:^|[_-])token(?:$|[_-])',
    '[a-z]Token$',
    '(?:^|[_-])url$',
    '(?:base|api|custom|webhook|proxy|endpoint|server|instance|host)Url$',
    '(?:base|api|custom|webhook|proxy|endpoint|server|instance|host)[_-]url$',
    '(?:^|[_-])headers?$',
    '[a-z]Headers?$',
].join('|'), 'i');

/** 对外分享导出 JSON 时额外剥离的本机 API 连接与 Profile ID 字段（保留功能预设名供随包附带的 featurePresets 恢复）。 */
const LOCAL_BINDING_KEY_RE = /^(?:connection_profile|connectionProfile|.*ApiPresetName|.*ProfileId|embeddingProfileId|rerankProfileId)$/i;

export function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

export function hasPrototypePollution(value, seen = new WeakSet(), depth = 0) {
    if (depth > MAX_PARSE_DEPTH) return true;
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
        if (value.length > MAX_ARRAY_ITEMS) return true;
        return value.some(item => hasPrototypePollution(item, seen, depth + 1));
    }
    for (const key of Object.keys(value)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
        if (hasPrototypePollution(value[key], seen, depth + 1)) return true;
    }
    return false;
}

export function isSensitiveOrScopedKey(key, { stripLocalBindings = false } = {}) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
    if (SCOPED_OVERRIDE_KEYS.has(key)) return true;
    if (SECRET_KEY_RE.test(key)) return true;
    if (stripLocalBindings && LOCAL_BINDING_KEY_RE.test(key)) return true;
    return false;
}

/**
 * 安全深拷贝并物理剥离敏感键、单聊覆写键与原型污染键。
 * 超过最大递归深度时返回 undefined，绝不透传原对象引用。
 */
export function sanitizeClone(value, depth = 0, options = {}) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        return value.length > MAX_STRING_CHARS ? value.slice(0, MAX_STRING_CHARS) : value;
    }
    if (typeof value !== 'object') return value;
    if (depth > MAX_CLONE_DEPTH) return undefined;
    if (Array.isArray(value)) {
        const sliced = value.length > MAX_ARRAY_ITEMS ? value.slice(0, MAX_ARRAY_ITEMS) : value;
        const arr = [];
        for (const item of sliced) {
            const cloned = sanitizeClone(item, depth + 1, options);
            if (cloned !== undefined) arr.push(cloned);
        }
        return arr;
    }
    if (!isPlainObject(value)) return undefined;
    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (isSensitiveOrScopedKey(key, options)) continue;
        const cloned = sanitizeClone(val, depth + 1, options);
        if (cloned !== undefined) {
            out[key] = cloned;
        }
    }
    return out;
}

/** 仅防原型污染的深拷贝（用于在原地还原时无损保留宿主本机私密字段）。 */
export function safeRawClone(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (depth > MAX_CLONE_DEPTH) return undefined;
    if (Array.isArray(value)) {
        const arr = [];
        for (const item of value) {
            const cloned = safeRawClone(item, depth + 1);
            if (cloned !== undefined) arr.push(cloned);
        }
        return arr;
    }
    if (!isPlainObject(value)) return undefined;
    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        const cloned = safeRawClone(val, depth + 1);
        if (cloned !== undefined) out[key] = cloned;
    }
    return out;
}

function stableArrayItemKey(item) {
    if (!isPlainObject(item)) return '';
    if (typeof item.id === 'string' && item.id.trim()) return `id:${item.id.trim()}`;
    if (typeof item.name === 'string' && item.name.trim()) return `name:${item.name.trim()}`;
    return '';
}

function extractPreservedFromArray(currentArr, incomingArr, opts, depth) {
    if (!Array.isArray(currentArr) || depth > MAX_CLONE_DEPTH) return null;
    const incomingList = Array.isArray(incomingArr) ? incomingArr : [];
    const incomingByKey = new Map();
    for (const item of incomingList) {
        const k = stableArrayItemKey(item);
        if (k && !incomingByKey.has(k)) incomingByKey.set(k, item);
    }
    const byKey = {};
    const byIndex = {};
    let hasAny = false;
    for (let i = 0; i < currentArr.length; i++) {
        const curItem = currentArr[i];
        if (!isPlainObject(curItem)) continue;
        const k = stableArrayItemKey(curItem);
        const matchIncoming = (k && incomingByKey.get(k)) || (isPlainObject(incomingList[i]) ? incomingList[i] : undefined);
        const child = extractLocalPreservedFields(curItem, matchIncoming, opts, depth + 1);
        if (child) {
            if (k) byKey[k] = child;
            byIndex[i] = child;
            hasAny = true;
        }
    }
    return hasAny ? { __preservedArray: true, byKey, byIndex } : null;
}

function extractLocalPreservedFields(currentObj, incomingObj, { preserveLocalBindings = false } = {}, depth = 0) {
    if (!isPlainObject(currentObj) || depth > MAX_CLONE_DEPTH) return null;
    const preserved = {};
    let hasAny = false;
    for (const [key, val] of Object.entries(currentObj)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key) || val === undefined) continue;
        const isSecretOrScoped = SCOPED_OVERRIDE_KEYS.has(key) || SECRET_KEY_RE.test(key);
        const isUnsetLocalBinding = preserveLocalBindings
            && LOCAL_BINDING_KEY_RE.test(key)
            && (!isPlainObject(incomingObj) || incomingObj[key] === undefined);
        if (isSecretOrScoped || isUnsetLocalBinding) {
            const cloned = safeRawClone(val, depth + 1);
            if (cloned !== undefined) {
                preserved[key] = cloned;
                hasAny = true;
            }
            continue;
        }
        if (Array.isArray(val)) {
            const nextIncoming = isPlainObject(incomingObj) ? incomingObj[key] : undefined;
            const childArr = extractPreservedFromArray(val, nextIncoming, { preserveLocalBindings }, depth + 1);
            if (childArr) {
                preserved[key] = childArr;
                hasAny = true;
            }
            continue;
        }
        if (isPlainObject(val)) {
            const nextIncoming = isPlainObject(incomingObj) ? incomingObj[key] : undefined;
            const child = extractLocalPreservedFields(val, nextIncoming, { preserveLocalBindings }, depth + 1);
            if (child) {
                preserved[key] = child;
                hasAny = true;
            }
        }
    }
    return hasAny ? preserved : null;
}

function mergePreservedFieldsInPlace(targetObj, preservedTree, depth = 0) {
    if (!isPlainObject(targetObj) || !isPlainObject(preservedTree) || depth > MAX_CLONE_DEPTH) return;
    for (const [key, val] of Object.entries(preservedTree)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        if (isPlainObject(val) && val.__preservedArray === true) {
            const targetArr = targetObj[key];
            if (!Array.isArray(targetArr)) continue;
            for (let i = 0; i < targetArr.length; i++) {
                const item = targetArr[i];
                if (!isPlainObject(item)) continue;
                const k = stableArrayItemKey(item);
                const itemPreserved = (k && Object.hasOwn(val.byKey, k) ? val.byKey[k] : null)
                    || (Object.hasOwn(val.byIndex, i) ? val.byIndex[i] : null);
                if (itemPreserved) {
                    mergePreservedFieldsInPlace(item, itemPreserved, depth + 1);
                }
            }
            continue;
        }
        if (SCOPED_OVERRIDE_KEYS.has(key) || SECRET_KEY_RE.test(key) || LOCAL_BINDING_KEY_RE.test(key) || !isPlainObject(val)) {
            targetObj[key] = val;
            continue;
        }
        if (!isPlainObject(targetObj[key])) {
            targetObj[key] = {};
        }
        mergePreservedFieldsInPlace(targetObj[key], val, depth + 1);
    }
}

/** 递归原地更新 plain object，保留顶层及嵌套子对象（如 `sd.illustration`、`sd.generationPresets`）的运行时引用不断裂。 */
export function replacePlainObjectInPlace(targetObj, nextObj, depth = 0) {
    if (!isPlainObject(targetObj) || !isPlainObject(nextObj) || depth > MAX_CLONE_DEPTH) return;
    for (const oldKey of Object.keys(targetObj)) {
        if (!Object.hasOwn(nextObj, oldKey)) {
            delete targetObj[oldKey];
        }
    }
    for (const [k, nextVal] of Object.entries(nextObj)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(k)) continue;
        if (isPlainObject(targetObj[k]) && isPlainObject(nextVal)) {
            replacePlainObjectInPlace(targetObj[k], nextVal, depth + 1);
        } else {
            targetObj[k] = nextVal;
        }
    }
}

/**
 * 原地替换宿主扩展对象键值：递归保持 `ext[key]` 及其嵌套子对象引用地址不变（避免断裂扩展内部缓存引用），
 * 同时保留宿主本机的认证凭据、私有服务 URL、对象数组内凭据与单聊级覆写不被抹除。
 */
export function restoreExtensionObjectInPlace(extContainer, key, incomingCleanObj, { preserveLocalBindings = false } = {}) {
    const cleanNext = isPlainObject(incomingCleanObj) ? sanitizeClone(incomingCleanObj) : {};
    const existing = extContainer[key];
    if (!isPlainObject(existing)) {
        extContainer[key] = cleanNext || {};
        return;
    }
    const preserved = extractLocalPreservedFields(existing, cleanNext, { preserveLocalBindings });
    replacePlainObjectInPlace(existing, isPlainObject(cleanNext) ? cleanNext : {});
    if (preserved) {
        mergePreservedFieldsInPlace(existing, preserved);
    }
}

/**
 * Restores `incoming` into the plain object `existing` in place (keeps the
 * object reference and the host's local secrets / bindings). Returns the
 * object to store: `existing` when it was a plain object, otherwise a fresh
 * sanitized copy of `incoming`.
 * @param {object|undefined} existing
 * @param {object} incoming
 * @param {{ preserveLocalBindings?: boolean }} [options]
 */
export function restoreObjectInPlace(existing, incoming, options = {}) {
    const holder = { value: existing };
    restoreExtensionObjectInPlace(holder, 'value', incoming, options);
    return holder.value;
}
