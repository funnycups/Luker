// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 工作台「历史设置备份与快照还原」核心引擎（零跨插件导入）。
// 支持：
//   1. 手动一键备份当前工作台与四大功能模块（记忆图 / 编排 / 联网搜索 / 画图 + 后台模型指派）配置；
//   2. 套用预制方案、导入预设包或执行「问问」修改前自动静默留档（按内容指纹去重）；
//   3. 跨页面刷新永久保留，随时一键原地无损还原（保留本地密钥与私有地址及对象引用不断裂，还原前自动生成保护点）；
//   4. 导出 / 导入标准备份 JSON 文件（物理剥离一切凭据、私有地址、单聊覆写、本地连接标识与原型链污染键，并执行白名单校验）。

import { i18n, i18nFormat } from '../i18n.js';
import {
    SIMPLE_PRESET_BUNDLES,
    describeCustomCombo,
    describeModuleSimplePresets,
    matchSimplePresetBundle,
    persistAndNotify,
    syncCheckboxEl,
    syncSelectEl,
} from '../simple-presets.js';

import { syncCardProfileAfterBackupRestore } from './simple-state.js';
import {
    buildFeaturePresetsMapSync,
    collectReferencedFeaturePresetNamesFromBackupPayload,
    hydrateFeaturePresetsFromContext,
    installBundledFeaturePresets,
    isApplicableFeaturePresetRef,
    remapOrchEntryPresetRefsInPlace,
    remapPresetRef,
    sanitizeFeaturePresetRef,
    validateFeaturePresetsMap,
} from '../../lib/feature-preset-bundle.js';

export const BACKUP_STORAGE_KEY = 'workbench.configBackups.v1';
export const BACKUP_FILE_FORMAT = 'luker-workbench-backup';
export const BACKUP_SCHEMA_VERSION = 1;

const MAX_MANUAL_BACKUPS = 20;
const MAX_AUTO_BACKUPS = 12;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PARSE_DEPTH = 32;
const MAX_CLONE_DEPTH = 24;
const MAX_ARRAY_ITEMS = 2000;
const MAX_STRING_CHARS = 200000;

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 单聊级覆写与运行态元数据键：全局备份严禁跨聊天捕获、导出或覆盖。 */
const SCOPED_OVERRIDE_KEYS = new Set(['chatOverrides', 'chat_metadata']);

/** 工作台中独立维护的自定义预设包存储键，不随设置快照互相覆盖。 */
const WORKBENCH_EXCLUDED_KEYS = new Set(['customPresetPacks', 'activeCustomPacks', 'customPacks']);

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

const EXT_SNAPSHOT_KEYS = Object.freeze([
    'memory_graph',
    'orchestrator',
    'search_tools',
    'sd',
]);

const ALLOWED_PAYLOAD_TOP_KEYS = new Set(['extensions', 'bindings', 'chatCompletion', 'auxiliaryPreset', 'featurePresets']);
const ALLOWED_EXTENSION_KEYS = new Set([
    ...EXT_SNAPSHOT_KEYS,
    'memory_lens',
    'workbench',
]);

const VALID_UI_MODES = new Set(['simple', 'advanced']);
const VALID_ENTRY_MODES = new Set(['topbar', 'pill', 'menu']);
const VALID_ORCH_MODES = new Set(['spec', 'single', 'loop', 'agenda', 'director', 'plan_execute', 'pipeline']);
const VALID_SAFE_SEARCH = new Set(['off', 'moderate', 'strict']);
const VALID_PROVIDER_ID_RE = /^[a-z0-9_-]{1,40}$/i;

function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function hasPrototypePollution(value, seen = new WeakSet(), depth = 0) {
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

function isSensitiveOrScopedKey(key, { stripLocalBindings = false } = {}) {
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
function sanitizeClone(value, depth = 0, options = {}) {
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
function safeRawClone(value, depth = 0) {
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

/**
 * 从当前宿主扩展对象递归提取需要原地保留的本机敏感凭据、私有地址、本地连接标识（当外部快照未携带时）与单聊覆写。
 * 支持对象数组（如 `sd.generationPresets.presets[*].config`、`sd.illustration.presets[*]`、`orchestrator` 子代理数组）按 id/name/索引对齐保留。
 */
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
function replacePlainObjectInPlace(targetObj, nextObj, depth = 0) {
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
function restoreExtensionObjectInPlace(extContainer, key, incomingCleanObj, { preserveLocalBindings = false } = {}) {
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

/** 剥离编排器预设库内可执行 JS 自定义工具（防止外部备份 JSON 绕过安全审查注入代码）。 */
function stripOrchestratorCustomTools(orchBlock) {
    const libs = orchBlock?.presetLibraries;
    if (!isPlainObject(libs)) return;
    for (const modeMap of Object.values(libs)) {
        if (!isPlainObject(modeMap)) continue;
        for (const preset of Object.values(modeMap)) {
            if (!isPlainObject(preset)) continue;
            if (Object.hasOwn(preset, 'customTools')) delete preset.customTools;
            if (Array.isArray(preset.subAgents)) {
                for (const agent of preset.subAgents) {
                    if (isPlainObject(agent) && Object.hasOwn(agent, 'customTools')) {
                        delete agent.customTools;
                    }
                }
            }
        }
    }
}

/**
 * 校验并规范化快照载荷：限制顶层与扩展键白名单，校验关键枚举与基础类型。
 * `strict = true` 用于外部文件导入，遇到未知键或非法枚举直接抛错拒绝。
 */
function validateAndNormalizePayload(rawPayload, { strict = false, stripLocalBindings = false } = {}) {
    if (!isPlainObject(rawPayload) || hasPrototypePollution(rawPayload)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (strict) {
        for (const topKey of Object.keys(rawPayload)) {
            if (!ALLOWED_PAYLOAD_TOP_KEYS.has(topKey)) {
                throw new Error(i18n('Invalid backup data'));
            }
        }
    }
    if (!isPlainObject(rawPayload.extensions)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (strict) {
        for (const [extKey, extVal] of Object.entries(rawPayload.extensions)) {
            if (!ALLOWED_EXTENSION_KEYS.has(extKey) || !isPlainObject(extVal)) {
                throw new Error(i18n('Invalid backup data'));
            }
        }
    }

    const cloneOpts = { stripLocalBindings };
    const cleanExt = {};

    for (const key of EXT_SNAPSHOT_KEYS) {
        const src = rawPayload.extensions[key];
        if (src === undefined) {
            cleanExt[key] = {};
            continue;
        }
        if (!isPlainObject(src)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
            cleanExt[key] = {};
            continue;
        }
        const block = sanitizeClone(src, 0, cloneOpts) || {};
        if (key === 'search_tools') {
            for (const bKey of ['enabled', 'preRequestEnabled', 'includeWorldInfoWithPreset']) {
                if (block[bKey] !== undefined && typeof block[bKey] !== 'boolean') {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block[bKey];
                }
            }
            if (block.provider !== undefined) {
                if (typeof block.provider !== 'string' || !VALID_PROVIDER_ID_RE.test(block.provider)) {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block.provider;
                }
            }
            if (block.safeSearch !== undefined && !VALID_SAFE_SEARCH.has(block.safeSearch)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete block.safeSearch;
            }
        } else if (key === 'orchestrator') {
            for (const bKey of ['enabled', 'singleAgentModeEnabled', 'includeWorldInfoWithPreset']) {
                if (block[bKey] !== undefined && typeof block[bKey] !== 'boolean') {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block[bKey];
                }
            }
            if (block.executionMode !== undefined && !VALID_ORCH_MODES.has(block.executionMode)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete block.executionMode;
            }
            if (strict || stripLocalBindings) {
                stripOrchestratorCustomTools(block);
            }
        } else if (key === 'memory_graph') {
            for (const bKey of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
                if (block[bKey] !== undefined && typeof block[bKey] !== 'boolean') {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block[bKey];
                }
            }
            if (block.recallMethod !== undefined && (typeof block.recallMethod !== 'string' || block.recallMethod.length > 40)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete block.recallMethod;
            }
        } else if (key === 'sd') {
            for (const bKey of ['interactive_mode', 'function_tool', 'wand_visible', 'command_visible']) {
                if (block[bKey] !== undefined && typeof block[bKey] !== 'boolean') {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block[bKey];
                }
            }
            if (block.illustration !== undefined) {
                if (!isPlainObject(block.illustration)) {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete block.illustration;
                } else {
                    for (const bKey of ['enabled', 'autoGenerate']) {
                        if (block.illustration[bKey] !== undefined && typeof block.illustration[bKey] !== 'boolean') {
                            if (strict) throw new Error(i18n('Invalid backup data'));
                            delete block.illustration[bKey];
                        }
                    }
                }
            }
        }
        cleanExt[key] = block;
    }

    if (rawPayload.extensions.memory_lens !== undefined) {
        const ml = rawPayload.extensions.memory_lens;
        if (!isPlainObject(ml)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else if (ml.tagFilter !== undefined) {
            if (!isPlainObject(ml.tagFilter)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
            } else {
                const tf = sanitizeClone(ml.tagFilter, 0, cloneOpts) || {};
                if (tf.enabled !== undefined && typeof tf.enabled !== 'boolean') {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete tf.enabled;
                }
                if (tf.presets !== undefined && (!Array.isArray(tf.presets) || tf.presets.length > 50)) {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                    delete tf.presets;
                }
                cleanExt.memory_lens = { tagFilter: tf };
            }
        }
    }

    if (rawPayload.extensions.workbench !== undefined) {
        const wbSrc = rawPayload.extensions.workbench;
        if (!isPlainObject(wbSrc)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else {
            const wb = sanitizeClone(wbSrc, 0, cloneOpts) || {};
            for (const exKey of WORKBENCH_EXCLUDED_KEYS) {
                delete wb[exKey];
            }
            if (stripLocalBindings) {
                if (isPlainObject(wb.ai)) {
                    const cleanAiPresets = {};
                    for (const [slotKey, slotVal] of Object.entries(wb.ai)) {
                        if (!isPlainObject(slotVal)) continue;
                        const presetRef = sanitizeFeaturePresetRef(slotVal.preset);
                        if (presetRef) cleanAiPresets[slotKey] = { preset: presetRef };
                    }
                    if (Object.keys(cleanAiPresets).length > 0) {
                        wb.ai = cleanAiPresets;
                    } else {
                        delete wb.ai;
                    }
                } else {
                    delete wb.ai;
                }
            }
            if (wb.uiMode !== undefined && !VALID_UI_MODES.has(wb.uiMode)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete wb.uiMode;
            }
            if (wb.entryMode !== undefined && !VALID_ENTRY_MODES.has(wb.entryMode)) {
                if (strict) throw new Error(i18n('Invalid backup data'));
                delete wb.entryMode;
            }
            cleanExt.workbench = wb;
        }
    }

    const out = { extensions: cleanExt };

    if (!stripLocalBindings && rawPayload.bindings !== undefined) {
        if (!isPlainObject(rawPayload.bindings)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else {
            const b = rawPayload.bindings;
            for (const bKey of ['selectedProfile', 'auxiliaryProfile', 'auxiliaryPreset']) {
                if (b[bKey] !== undefined && (typeof b[bKey] !== 'string' || b[bKey].length > 200)) {
                    if (strict) throw new Error(i18n('Invalid backup data'));
                }
            }
            out.bindings = {
                selectedProfile: typeof b.selectedProfile === 'string' ? b.selectedProfile.slice(0, 200) : '',
                auxiliaryProfile: typeof b.auxiliaryProfile === 'string' ? b.auxiliaryProfile.slice(0, 200) : '',
                auxiliaryPreset: typeof b.auxiliaryPreset === 'string' ? b.auxiliaryPreset.slice(0, 200) : '',
            };
        }
    }

    if (rawPayload.auxiliaryPreset !== undefined) {
        const auxPre = sanitizeFeaturePresetRef(rawPayload.auxiliaryPreset);
        if (auxPre) out.auxiliaryPreset = auxPre;
    }

    if (rawPayload.featurePresets !== undefined && rawPayload.featurePresets !== null) {
        const fpCheck = validateFeaturePresetsMap(rawPayload.featurePresets);
        if (!fpCheck.ok) {
            if (strict) throw new Error(i18n('Invalid backup data'));
        } else if (fpCheck.count > 0) {
            out.featurePresets = fpCheck.map;
        }
    }

    if (rawPayload.chatCompletion !== undefined) {
        if (!isPlainObject(rawPayload.chatCompletion)) {
            if (strict) throw new Error(i18n('Invalid backup data'));
            out.chatCompletion = { function_calling: false };
        } else {
            const cc = rawPayload.chatCompletion;
            if (cc.function_calling !== undefined && typeof cc.function_calling !== 'boolean') {
                if (strict) throw new Error(i18n('Invalid backup data'));
            }
            out.chatCompletion = {
                function_calling: Boolean(cc.function_calling),
            };
        }
    } else {
        out.chatCompletion = { function_calling: false };
    }

    return out;
}

function stableSortKeys(value) {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(stableSortKeys);
    const out = {};
    for (const key of Object.keys(value).sort()) {
        if (value[key] !== undefined) {
            out[key] = stableSortKeys(value[key]);
        }
    }
    return out;
}

function hashText(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    }
    return (h >>> 0).toString(36);
}

/** 计算配置快照的内容指纹，用于去重与判断「当前一致」。 */
export function computeSnapshotFingerprint(payload) {
    if (!isPlainObject(payload)) return '';
    return hashText(JSON.stringify(stableSortKeys(payload)));
}

/** 从宿主上下文提取安全、与还原严格对称的配置快照载荷。 */
export function captureConfigPayload(ctx) {
    const ext = ctx?.extensionSettings && typeof ctx.extensionSettings === 'object'
        ? ctx.extensionSettings
        : {};
    const chatCfg = ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
        ? ctx.chatCompletionSettings
        : {};

    const extensions = {};
    for (const key of EXT_SNAPSHOT_KEYS) {
        extensions[key] = isPlainObject(ext[key]) ? (sanitizeClone(ext[key]) || {}) : {};
    }

    if (isPlainObject(ext.memory_lens?.tagFilter)) {
        extensions.memory_lens = {
            tagFilter: sanitizeClone(ext.memory_lens.tagFilter) || {},
        };
    }

    if (isPlainObject(ext.workbench)) {
        const wb = sanitizeClone(ext.workbench) || {};
        for (const exKey of WORKBENCH_EXCLUDED_KEYS) {
            delete wb[exKey];
        }
        if (wb.uiMode !== undefined && !VALID_UI_MODES.has(wb.uiMode)) {
            delete wb.uiMode;
        }
        if (wb.entryMode !== undefined && !VALID_ENTRY_MODES.has(wb.entryMode)) {
            delete wb.entryMode;
        }
        extensions.workbench = wb;
    }

    const cm = isPlainObject(ext.connectionManager) ? ext.connectionManager : {};
    const bindings = {
        selectedProfile: String(cm.selectedProfile || ''),
        auxiliaryProfile: String(cm.auxiliaryProfile || ''),
        auxiliaryPreset: String(cm.auxiliaryPreset || ''),
    };

    const chatCompletion = {
        function_calling: Boolean(chatCfg.function_calling),
    };

    return {
        extensions,
        bindings,
        chatCompletion,
    };
}

/** 生成人类可读的快照摘要标签数组（供备份卡片一目了然展示）。 */
export function buildSnapshotSummaryTags(payload) {
    if (!isPlainObject(payload)) return [];
    const mockCtx = {
        extensionSettings: {
            ...(isPlainObject(payload.extensions) ? payload.extensions : {}),
            connectionManager: isPlainObject(payload.bindings) ? payload.bindings : {},
        },
        chatCompletionSettings: isPlainObject(payload.chatCompletion) ? payload.chatCompletion : {},
    };
    const tags = [];
    const bundleId = matchSimplePresetBundle(mockCtx);
    if (bundleId) {
        const hit = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
        if (hit) tags.push(hit.title());
    } else {
        const combo = describeCustomCombo(mockCtx);
        if (combo) tags.push(combo);
    }

    const mods = describeModuleSimplePresets(mockCtx);
    if (mods.memory?.enabled) {
        tags.push(`${i18n('Memory Graph')}`);
    }
    if (mods.search_tools?.enabled) {
        tags.push(`${i18n('Web Search')}`);
    }
    if (mods.sd?.enabled) {
        tags.push(`${i18n('Drawing Studio')}`);
    }
    if (mods.orch?.enabled) {
        tags.push(`${i18n('Orchestration Boost')}`);
    }
    if (!tags.length) {
        tags.push(i18n('Pure Chat'));
    }
    const auxName = String(payload.bindings?.auxiliaryProfile || '').trim();
    if (auxName) {
        tags.push(i18nFormat('Helper: ${0}', auxName));
    }
    const fpCount = isPlainObject(payload.featurePresets) ? Object.keys(payload.featurePresets).length : 0;
    if (fpCount > 0) {
        tags.push(i18nFormat('${0} feature preset(s) bundled', fpCount));
    }
    return [...new Set(tags)].slice(0, 5);
}

function formatDefaultBackupTitle(payload, kind = 'manual') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const mockCtx = {
        extensionSettings: payload?.extensions || {},
        chatCompletionSettings: payload?.chatCompletion || {},
    };
    const bundleId = matchSimplePresetBundle(mockCtx);
    const hit = bundleId ? SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId) : null;
    const summaryLabel = hit ? hit.title() : i18n('Custom setup');
    return kind === 'auto'
        ? i18nFormat('Auto backup · ${0}', summaryLabel)
        : `${stamp} · ${summaryLabel}`;
}

function formatExportFilename(title = '', now = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const slug = String(title || '')
        .trim()
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24);
    return slug ? `luker-backup-${stamp}-${slug}.json` : `luker-backup-${stamp}.json`;
}

function remapBackupPayloadPresetRefsInPlace(snapExt, nameMap) {
    if (!isPlainObject(snapExt) || !isPlainObject(nameMap) || Object.keys(nameMap).length === 0) return;
    if (isPlainObject(snapExt.memory_graph)) {
        for (const k of ['extractPresetName', 'recallPresetName', 'ragRewriteLlmPresetName', 'requestLlmPresetName']) {
            if (typeof snapExt.memory_graph[k] === 'string' && snapExt.memory_graph[k].trim()) {
                snapExt.memory_graph[k] = remapPresetRef(snapExt.memory_graph[k], nameMap);
            }
        }
    }
    if (isPlainObject(snapExt.orchestrator)) {
        if (typeof snapExt.orchestrator.llmNodePresetName === 'string' && snapExt.orchestrator.llmNodePresetName.trim()) {
            snapExt.orchestrator.llmNodePresetName = remapPresetRef(snapExt.orchestrator.llmNodePresetName, nameMap);
        }
        if (isPlainObject(snapExt.orchestrator.presetLibraries)) {
            for (const modeMap of Object.values(snapExt.orchestrator.presetLibraries)) {
                if (!isPlainObject(modeMap)) continue;
                for (const presetEntry of Object.values(modeMap)) {
                    remapOrchEntryPresetRefsInPlace(presetEntry, nameMap);
                }
            }
        }
    }
    if (isPlainObject(snapExt.search_tools)) {
        if (typeof snapExt.search_tools.agentPresetName === 'string' && snapExt.search_tools.agentPresetName.trim()) {
            snapExt.search_tools.agentPresetName = remapPresetRef(snapExt.search_tools.agentPresetName, nameMap);
        }
    }
    if (isPlainObject(snapExt.workbench?.ai)) {
        for (const slotVal of Object.values(snapExt.workbench.ai)) {
            if (isPlainObject(slotVal) && typeof slotVal.preset === 'string' && slotVal.preset.trim()) {
                slotVal.preset = remapPresetRef(slotVal.preset, nameMap);
            }
        }
    }
}

/**
 * 将配置快照安全原地写回宿主上下文，保留本机敏感字段与扩展对象引用，同步原生控件并触发全局刷新。
 */
export async function applyConfigPayload(ctx, payload, { registry = null } = {}) {
    if (!ctx || typeof ctx !== 'object' || !isPlainObject(payload)) {
        throw new Error(i18n('Invalid backup data'));
    }
    const normalized = validateAndNormalizePayload(payload, { strict: false });

    // 先将随包附带的 Luker 功能预设安全写入 OpenAI 预设库（严格 select: false 绝不切主聊天预设，撞名自动避让）
    const presetInstall = await installBundledFeaturePresets(ctx, normalized.featurePresets);
    const nameMap = presetInstall.nameMap;

    if (!ctx.extensionSettings || typeof ctx.extensionSettings !== 'object') {
        ctx.extensionSettings = {};
    }
    const ext = ctx.extensionSettings;
    const snapExt = normalized.extensions;
    remapBackupPayloadPresetRefsInPlace(snapExt, nameMap);
    const isExternalSharePayload = !isPlainObject(normalized.bindings);

    for (const key of EXT_SNAPSHOT_KEYS) {
        restoreExtensionObjectInPlace(ext, key, snapExt[key], {
            preserveLocalBindings: isExternalSharePayload,
        });
    }

    if (isPlainObject(snapExt.memory_lens?.tagFilter)) {
        ext.memory_lens = isPlainObject(ext.memory_lens) ? ext.memory_lens : {};
        ext.memory_lens.tagFilter = sanitizeClone(snapExt.memory_lens.tagFilter) || {};
        try {
            globalThis.dispatchEvent?.(new CustomEvent('memory-lens:tagfilter'));
        } catch { /* ignore */ }
    } else if (isPlainObject(ext.memory_lens?.tagFilter)) {
        delete ext.memory_lens.tagFilter;
        try {
            globalThis.dispatchEvent?.(new CustomEvent('memory-lens:tagfilter'));
        } catch { /* ignore */ }
    }

    if (isPlainObject(snapExt.workbench)) {
        const preservedPacks = ext.workbench?.customPresetPacks;
        const preservedActive = ext.workbench?.activeCustomPacks;
        const preservedLegacy = ext.workbench?.customPacks;
        const preservedAi = (isExternalSharePayload || snapExt.workbench.ai === undefined) && isPlainObject(ext.workbench?.ai)
            ? safeRawClone(ext.workbench.ai)
            : null;
        const wbTarget = isPlainObject(ext.workbench) ? ext.workbench : {};
        replacePlainObjectInPlace(wbTarget, sanitizeClone(snapExt.workbench) || {});
        if (Array.isArray(preservedPacks)) wbTarget.customPresetPacks = preservedPacks;
        if (isPlainObject(preservedActive)) wbTarget.activeCustomPacks = preservedActive;
        if (Array.isArray(preservedLegacy)) wbTarget.customPacks = preservedLegacy;
        if (preservedAi) {
            // 外部导入合并功能预设名时，绝不覆盖本机已绑定的 connection 连接名
            if (isExternalSharePayload && isPlainObject(snapExt.workbench.ai)) {
                for (const [slotKey, slotVal] of Object.entries(snapExt.workbench.ai)) {
                    if (!isPlainObject(slotVal)) continue;
                    const presetRef = sanitizeFeaturePresetRef(slotVal.preset);
                    if (presetRef && isApplicableFeaturePresetRef(ctx, presetRef)) {
                        preservedAi[slotKey] = isPlainObject(preservedAi[slotKey]) ? preservedAi[slotKey] : {};
                        preservedAi[slotKey].preset = presetRef;
                    }
                }
            }
            wbTarget.ai = preservedAi;
        }
        ext.workbench = wbTarget;

        if (VALID_UI_MODES.has(ext.workbench.uiMode)) {
            registry?.setUiMode?.(ext.workbench.uiMode, ctx);
        }
        if (VALID_ENTRY_MODES.has(ext.workbench.entryMode)) {
            registry?.setEntryMode?.(ext.workbench.entryMode, ctx);
        }
    }

    // 仅在目标 API 连接真实存在于当前 profiles 列表（或为空串执行解绑）时恢复指派，绝不写入悬空引用
    if (isPlainObject(normalized.bindings)) {
        ext.connectionManager = isPlainObject(ext.connectionManager) ? ext.connectionManager : {};
        const profiles = Array.isArray(ext.connectionManager.profiles) ? ext.connectionManager.profiles : [];
        const hasId = (id) => !id || profiles.some(p => String(p?.id || '') === id);
        const hasName = (name) => !name || profiles.some(p => String(p?.name || '') === name);

        const cmApi = ctx.getExtensionApi?.('connection-manager');
        const auxProfile = String(normalized.bindings.auxiliaryProfile || '');
        const auxPreset = String(normalized.bindings.auxiliaryPreset || '');
        if (hasName(auxProfile)) {
            if (typeof cmApi?.setAuxiliaryConfig === 'function') {
                const res = await cmApi.setAuxiliaryConfig({ profileName: auxProfile, presetName: auxPreset });
                if (!res || res.ok !== false) {
                    ext.connectionManager.auxiliaryProfile = auxProfile;
                    ext.connectionManager.auxiliaryPreset = auxPreset;
                }
            } else {
                ext.connectionManager.auxiliaryProfile = auxProfile;
                ext.connectionManager.auxiliaryPreset = auxPreset;
            }
        }

        const mainId = String(normalized.bindings.selectedProfile || '');
        if (hasId(mainId)) {
            if (typeof cmApi?.selectMainProfile === 'function') {
                const res = await cmApi.selectMainProfile(mainId);
                if (!res || res.ok !== false) {
                    ext.connectionManager.selectedProfile = mainId;
                }
            } else {
                ext.connectionManager.selectedProfile = mainId;
            }
        }
    } else if (normalized.auxiliaryPreset) {
        const mappedAuxPreset = remapPresetRef(normalized.auxiliaryPreset, nameMap);
        if (isApplicableFeaturePresetRef(ctx, mappedAuxPreset)) {
            ext.connectionManager = isPlainObject(ext.connectionManager) ? ext.connectionManager : {};
            const cmApi = ctx.getExtensionApi?.('connection-manager');
            if (typeof cmApi?.setAuxiliaryConfig === 'function') {
                const res = await cmApi.setAuxiliaryConfig({ presetName: mappedAuxPreset });
                if (!res || res.ok !== false) {
                    ext.connectionManager.auxiliaryPreset = mappedAuxPreset;
                }
            } else {
                ext.connectionManager.auxiliaryPreset = mappedAuxPreset;
            }
        }
    }

    if (isPlainObject(normalized.chatCompletion) && ctx.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
        if (typeof normalized.chatCompletion.function_calling === 'boolean') {
            ctx.chatCompletionSettings.function_calling = normalized.chatCompletion.function_calling;
            syncCheckboxEl('openai_function_calling', normalized.chatCompletion.function_calling);
        }
    }

    // 同步四大扩展原生抽屉控件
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

    // 与按角色卡记住方案保持一致，避免切卡或取消记住时把刚还原的快照弹回旧全局
    syncCardProfileAfterBackupRestore(ctx);
    persistAndNotify(ctx, registry, { emitOrchChanged: true });
}

/**
 * 裁剪手动/自动备份上限；若提供 `pinnedId`（如正在被还原的第 12 条最旧自动备份），
 * 确保其不会被刚插入的「还原前留档」挤出列表。
 */
function pruneBackupList(entries, pinnedId = '') {
    const manuals = [];
    const autos = [];
    let pinnedEntry = null;
    for (const item of entries) {
        if (!item || !isPlainObject(item.payload)) continue;
        if (pinnedId && item.id === pinnedId) {
            pinnedEntry = item;
        }
        if (item.kind === 'auto') {
            if (autos.length < MAX_AUTO_BACKUPS) autos.push(item);
        } else if (manuals.length < MAX_MANUAL_BACKUPS) {
            manuals.push(item);
        }
    }
    if (pinnedEntry) {
        if (pinnedEntry.kind === 'auto' && !autos.some(e => e.id === pinnedEntry.id)) {
            if (autos.length >= MAX_AUTO_BACKUPS && autos.length > 0) {
                autos[autos.length - 1] = pinnedEntry;
            } else {
                autos.push(pinnedEntry);
            }
        } else if (pinnedEntry.kind !== 'auto' && !manuals.some(e => e.id === pinnedEntry.id)) {
            if (manuals.length >= MAX_MANUAL_BACKUPS && manuals.length > 0) {
                manuals[manuals.length - 1] = pinnedEntry;
            } else {
                manuals.push(pinnedEntry);
            }
        }
    }
    return [...manuals, ...autos].sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
}

function isQuotaExceededError(err) {
    if (!err) return false;
    if (err.code === 22 || err.code === 1014) return true;
    const combined = `${err.name || ''} ${err.message || ''}`;
    return /QuotaExceeded|NS_ERROR_DOM_QUOTA_REACHED|quota/i.test(combined);
}

/** 校验导入的外部备份 JSON 文本（严格白名单与枚举校验）。 */
export function parseBackupJson(rawText) {
    const str = typeof rawText === 'string' ? rawText.trim() : '';
    if (!str) {
        throw new Error(i18n('Backup file is empty'));
    }
    if (str.length > MAX_FILE_BYTES) {
        throw new Error(i18n('Backup file exceeds maximum size limit'));
    }
    let parsed;
    try {
        parsed = JSON.parse(str);
    } catch {
        throw new Error(i18n('Backup file is not valid JSON'));
    }
    if (!isPlainObject(parsed) || hasPrototypePollution(parsed)) {
        throw new Error(i18n('Invalid backup data'));
    }
    if (parsed.format !== BACKUP_FILE_FORMAT || Number(parsed.schemaVersion) !== BACKUP_SCHEMA_VERSION) {
        throw new Error(i18n('Unsupported backup file format'));
    }
    const cleanPayload = validateAndNormalizePayload(parsed.payload, { strict: true });
    return {
        title: String(parsed.title || '').trim().slice(0, 60) || formatDefaultBackupTitle(cleanPayload, 'manual'),
        note: String(parsed.note || '').trim().slice(0, 120),
        at: Number.isFinite(Number(parsed.exportedAt)) ? Number(parsed.exportedAt) : Date.now(),
        payload: cleanPayload,
    };
}

/**
 * 创建绑定到当前账号本地存储的历史设置备份管理器。
 */
export function createConfigBackupStore(storage = null, {
    getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null,
    registry = null,
} = {}) {
    const listeners = new Set();
    let entries = [];
    let restoring = false;

    const loadFromStorage = () => {
        const raw = storage?.getItem?.(BACKUP_STORAGE_KEY);
        if (!raw) return;
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && !hasPrototypePollution(parsed)) {
                const validItems = [];
                for (const item of parsed) {
                    if (!isPlainObject(item) || !isPlainObject(item.payload)) continue;
                    try {
                        const cleanPayload = validateAndNormalizePayload(item.payload, { strict: false });
                        validItems.push({
                            ...item,
                            kind: item.kind === 'auto' ? 'auto' : 'manual',
                            title: String(item.title || '').slice(0, 60),
                            note: String(item.note || '').slice(0, 120),
                            payload: cleanPayload,
                            fingerprint: computeSnapshotFingerprint(cleanPayload),
                        });
                    } catch { /* skip malformed historical entry */ }
                }
                entries = pruneBackupList(validItems);
            }
        } catch (err) {
            console.warn('[workbench/config-backups] failed to parse stored backups:', err);
        }
    };
    loadFromStorage();

    const notify = () => {
        for (const fn of [...listeners]) {
            try { fn(); } catch (err) { console.error('[workbench/config-backups] listener error:', err); }
        }
    };

    const commitEntries = (candidateEntries, { pinnedId = '', protectNewId = '', throwOnStorageError = false } = {}) => {
        const prevEntries = entries;
        let working = pruneBackupList(candidateEntries, pinnedId);

        if (typeof storage?.setItem === 'function') {
            let saved = false;
            let lastErr = null;
            while (!saved) {
                try {
                    storage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(working));
                    saved = true;
                } catch (err) {
                    lastErr = err;
                    if (!isQuotaExceededError(err)) break;
                    // 配额超限时优先淘汰最旧的非锁定自动备份重试写盘
                    let evictIdx = -1;
                    for (let i = working.length - 1; i >= 0; i--) {
                        const candidate = working[i];
                        if (
                            candidate.kind === 'auto'
                            && candidate.id !== pinnedId
                            && candidate.id !== protectNewId
                        ) {
                            evictIdx = i;
                            break;
                        }
                    }
                    if (evictIdx === -1) break;
                    working = working.filter((_, idx) => idx !== evictIdx);
                }
            }
            if (!saved) {
                entries = prevEntries;
                console.warn('[workbench/config-backups] failed to save backups:', lastErr);
                if (throwOnStorageError) {
                    throw new Error(i18n('Browser storage is full — delete old backups and try again'));
                }
                return false;
            }
        }

        entries = working;
        notify();
        return true;
    };

    function currentFingerprint(ctx = getContext()) {
        if (!ctx) return '';
        return computeSnapshotFingerprint(captureConfigPayload(ctx));
    }

    function createBackup({
        title = '',
        note = '',
        kind = 'manual',
        reason = '',
        pinnedId = '',
        throwOnStorageError = kind !== 'auto',
    } = {}, ctx = getContext()) {
        if (!ctx) throw new Error(i18n('Luker context is unavailable'));
        const payload = captureConfigPayload(ctx);
        const fingerprint = computeSnapshotFingerprint(payload);
        const cleanKind = kind === 'auto' ? 'auto' : 'manual';
        const resolvedTitle = String(title || '').trim().slice(0, 60) || formatDefaultBackupTitle(payload, cleanKind);
        const resolvedNote = String(note || reason || '').trim().slice(0, 120);
        const entry = {
            id: `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: cleanKind,
            title: resolvedTitle,
            note: resolvedNote,
            at: Date.now(),
            fingerprint,
            payload,
        };
        const ok = commitEntries([entry, ...entries], {
            pinnedId,
            protectNewId: entry.id,
            throwOnStorageError,
        });
        return ok ? entry : null;
    }

    /**
     * 在套用预设或自动修改前静默创建保护快照。
     * 若当前指纹与最新一条备份完全一致，则直接复用不重复刷屏。
     */
    function ensureAutoBackup({ reason = '' } = {}, ctx = getContext()) {
        if (!ctx) return null;
        const payload = captureConfigPayload(ctx);
        const fp = computeSnapshotFingerprint(payload);
        if (!fp) return null;
        if (entries.length > 0 && entries[0].fingerprint === fp) {
            return entries[0];
        }
        return createBackup({ kind: 'auto', reason, throwOnStorageError: false }, ctx);
    }

    async function restore(id, ctx = getContext()) {
        if (restoring) {
            throw new Error(i18n('Another backup restore is already in progress'));
        }
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        if (!ctx) throw new Error(i18n('Luker context is unavailable'));

        restoring = true;
        try {
            // 若当前配置尚未存在于任何备份中，先自动留存保护点，同时锁定 target.id 防止被上限淘汰挤出
            const curFp = currentFingerprint(ctx);
            if (curFp && curFp !== target.fingerprint && !entries.some(e => e.fingerprint === curFp)) {
                createBackup({
                    kind: 'auto',
                    title: i18n('Auto backup · Before restore'),
                    reason: i18nFormat('Saved automatically before restoring "${0}"', target.title),
                    pinnedId: target.id,
                    throwOnStorageError: false,
                }, ctx);
            }

            await applyConfigPayload(ctx, target.payload, { registry });

            // 若还原的是不含本机连接绑定的外部导入分享包，还原后对齐当前本机快照指纹以保持「当前一致」状态准确
            if (!isPlainObject(target.payload.bindings)) {
                const syncedPayload = captureConfigPayload(ctx);
                const syncedFp = computeSnapshotFingerprint(syncedPayload);
                entries = entries.map(e => (e.id === target.id
                    ? { ...e, payload: syncedPayload, fingerprint: syncedFp }
                    : e));
                commitEntries(entries, { pinnedId: target.id, throwOnStorageError: false });
            } else {
                notify();
            }
            return entries.find(e => e.id === target.id) || target;
        } finally {
            restoring = false;
        }
    }

    function remove(id) {
        const next = entries.filter(e => e.id !== id);
        if (next.length !== entries.length) {
            commitEntries(next, { throwOnStorageError: false });
            return true;
        }
        return false;
    }

    /**
     * 导出标准备份 JSON（同步版）。默认 `redactBindings = true` 面向外部分享，剥离所有本机 API 连接名称与 Profile ID，
     * 同时自动附带后台功能实际引用的自定义 OpenAI 预设（已清洗连接与密钥字段，绝不带主聊天预设）。
     */
    function exportJson(id, { redactBindings = true, preloadedFeaturePresets = null } = {}, ctx = getContext()) {
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        const stripBindings = redactBindings !== false;
        const exportedPayload = validateAndNormalizePayload(target.payload, {
            strict: false,
            stripLocalBindings: stripBindings,
        });
        if (stripBindings) {
            const auxPresetRef = sanitizeFeaturePresetRef(
                target.payload?.bindings?.auxiliaryPreset || target.payload?.auxiliaryPreset,
            );
            if (auxPresetRef) {
                exportedPayload.auxiliaryPreset = auxPresetRef;
            }
        }
        const refNames = collectReferencedFeaturePresetNamesFromBackupPayload(exportedPayload);
        const existingBundled = isPlainObject(target.payload?.featurePresets) ? target.payload.featurePresets : null;
        const mergedPreloaded = existingBundled || preloadedFeaturePresets
            ? { ...(existingBundled || {}), ...(isPlainObject(preloadedFeaturePresets) ? preloadedFeaturePresets : {}) }
            : null;
        const bundledPresets = buildFeaturePresetsMapSync(ctx, refNames, mergedPreloaded);
        if (Object.keys(bundledPresets).length > 0) {
            exportedPayload.featurePresets = bundledPresets;
        }
        const doc = {
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            title: target.title,
            note: target.note || '',
            exportedAt: Date.now(),
            payload: exportedPayload,
        };
        return {
            entry: target,
            filename: formatExportFilename(target.title),
            json: `${JSON.stringify(doc, null, 2)}\n`,
        };
    }

    /**
     * 异步导出标准备份 JSON：先按需水合所有被引用的自定义 OpenAI 功能预设（避开 Luker 2.9+ 未水合空壳），再执行导出。
     */
    async function exportJsonAsync(id, { redactBindings = true } = {}, ctx = getContext()) {
        const target = entries.find(e => e.id === id);
        if (!target) throw new Error(i18n('Backup entry not found'));
        const refNames = collectReferencedFeaturePresetNamesFromBackupPayload(target.payload);
        const preloadedFeaturePresets = refNames.length > 0 && ctx
            ? await hydrateFeaturePresetsFromContext(ctx, refNames)
            : null;
        return exportJson(id, { redactBindings, preloadedFeaturePresets }, ctx);
    }

    async function importJson(rawText, { applyImmediately = false } = {}, ctx = getContext()) {
        const parsed = parseBackupJson(rawText);
        const fingerprint = computeSnapshotFingerprint(parsed.payload);
        const entry = {
            id: `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'manual',
            title: parsed.title,
            note: parsed.note || i18n('Imported from backup file'),
            at: Date.now(),
            fingerprint,
            payload: parsed.payload,
        };
        commitEntries([entry, ...entries], {
            protectNewId: entry.id,
            throwOnStorageError: true,
        });
        if (applyImmediately && ctx) {
            return await restore(entry.id, ctx);
        }
        return entry;
    }

    function list() {
        const curFp = currentFingerprint();
        return entries.map(e => ({
            id: e.id,
            kind: e.kind,
            title: e.title,
            note: e.note || '',
            at: e.at,
            fingerprint: e.fingerprint,
            isCurrent: Boolean(curFp && e.fingerprint === curFp),
            tags: buildSnapshotSummaryTags(e.payload),
        }));
    }

    return {
        list,
        count: () => entries.length,
        currentFingerprint,
        createManual: (opts = {}, ctx = getContext()) => createBackup({ ...opts, kind: 'manual', throwOnStorageError: true }, ctx),
        ensureAutoBackup,
        restore,
        remove,
        exportJson,
        exportJsonAsync,
        importJson,
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    };
}
