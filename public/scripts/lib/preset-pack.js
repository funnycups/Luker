// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// Luker 奶人版预设包统一协议与强校验引擎（v1 · 规则写死）
// ============================================================================
//
// 规范定位：
//   - 唯一格式标识：format = "luker-preset-pack"，schemaVersion = 1
//   - 5 种合法类型：bundle（总体整包）| memory（记忆图）| orchestrator（编排）| search（联网搜索）| image（画图画室）
//   - 铁律红线：双道白名单 + 递归敏感键剥离，严禁导出或导入任何 API Key、连接配置名、私有凭据与聊天记录。
//   - 零跨插件导入：位于平台公共层 `public/scripts/lib/`，所有模块仅通过 Luker context 与 extensionSettings 交互。

import {
    buildFeaturePresetsMapSync,
    collectOrchEntryPresetRefs,
    collectReferencedFeaturePresetNamesFromContext,
    hydrateFeaturePresetsFromContext,
    installBundledFeaturePresets,
    isApplicableFeaturePresetRef,
    isCustomOpenAIPresetRef,
    remapOrchEntryPresetRefsInPlace,
    remapPresetRef,
    sanitizeFeaturePresetRef,
    validateFeaturePresetsMap,
} from './feature-preset-bundle.js';

export const PRESET_PACK_FORMAT = 'luker-preset-pack';
export const PRESET_PACK_SCHEMA_VERSION = 1;

export const PRESET_PACK_KINDS = Object.freeze([
    'bundle',
    'memory',
    'orchestrator',
    'search',
    'image',
]);

export const BUNDLE_MODULE_KINDS = Object.freeze([
    'memory',
    'orchestrator',
    'search',
    'image',
]);

export const PRESET_PACK_LIMITS = Object.freeze({
    maxFileBytes: 2 * 1024 * 1024,
    maxNameLen: 40,
    maxAuthorLen: 24,
    maxDescLen: 160,
    maxTags: 6,
    maxTagLen: 16,
    maxCustomPacks: 40,
    maxNodeTypes: 24,
    maxColumnsPerType: 24,
    maxPromptLen: 32000,
    maxOrchEntryBytes: 320 * 1024,
});

const VALID_MEMORY_EXTRACT_MODES = new Set(['oneshot', 'crawl']);
const VALID_MEMORY_RECALL_METHODS = new Set(['llm', 'rag', 'hybrid']);
const VALID_ORCH_MODES = new Set(['loop', 'director', 'agenda', 'plan_execute', 'pipeline']);
const VALID_SEARCH_PROVIDERS = new Set(['ddg', 'tavily', 'serper', 'brave', 'searxng', 'jina', 'custom']);

const MEMORY_PROMPT_KEYS = Object.freeze([
    'extractTemplate',
    'extractEdgeRules',
    'extractCrawlSystemPrompt',
    'recallRouteSystemPrompt',
    'recallFinalizeSystemPrompt',
    'ragRewriteSystemPrompt',
    'graphIterSystemPrompt',
    'configIterSystemPrompt',
]);

const ORCH_RUNTIME_BOOL_KEYS = Object.freeze(['includeWorldInfoWithPreset']);
const ORCH_RUNTIME_INT_BOUNDS = Object.freeze({
    maxRecentMessages: { min: 1, max: 100 },
    capsuleInjectPosition: { min: 0, max: 10 },
    capsuleInjectDepth: { min: 0, max: 100 },
    capsuleInjectRole: { min: 0, max: 4 },
    reviewRerunMaxRounds: { min: 0, max: 10 },
    nodeIterationMaxRounds: { min: 1, max: 120 },
    toolCallRetryMax: { min: 0, max: 10 },
});

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 递归黑名单：无论处于对象哪一层，一律物理剔除，绝不把 API Key 或连接名带入/带出分享包。 */
const BANNED_SECRET_KEY_RE = /^(?:api[_-]?key|secret(?:[_-]?id)?|password|proxy[_-]?password|token|access[_-]?token|refresh[_-]?token|authorization|cookie|bearer|private[_-]?key|webhook(?:[_-]?url)?|chatOverrides|chat_metadata|.*ApiPresetName|.*LlmPresetName|.*PresetName|.*ProfileId|embeddingProfileId|rerankProfileId|apiUrl|api_url|customUrl|custom_url|baseUrl|base_url|connection|connectionProfile)$/i;

/** 放行明确安全的非凭据配置键（如标签方案名、编排节点绑定的 OpenAI 提示词预设名；API 连接名与密钥依然严格剥离）。 */
const SAFE_KEY_ALLOWLIST = new Set(['profileName', 'promptPresetName']);

const TAG_FILTER_CHANGED_EVENT = 'memory-lens:tagfilter';
const ORCH_CONFIG_CHANGED_EVENT = 'luker.orchestrator.config-changed';
const CUSTOM_PACKS_CHANGED_EVENT = 'luker:preset-packs-changed';

const SD_FLAGS = [
    ['interactive_mode', 'sd_interactive_mode'],
    ['function_tool', 'sd_function_tool'],
    ['wand_visible', 'sd_wand_visible'],
    ['command_visible', 'sd_command_visible'],
];

// ---------------------------------------------------------------------------
// 内部通用工具
// ---------------------------------------------------------------------------

function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

function clampInt(raw, min, max, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    let out = Math.floor(n);
    if (Number.isFinite(min)) out = Math.max(min, out);
    if (Number.isFinite(max)) out = Math.min(max, out);
    return out;
}

function trimStr(raw, maxLen) {
    const s = String(raw ?? '').trim();
    if (!maxLen || s.length <= maxLen) return s;
    return s.slice(0, maxLen).trim();
}

function byteLengthUtf8(text) {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(String(text || '')).length;
    }
    return String(text || '').length * 2;
}

function slugifyId(text, fallback = 'pack') {
    const cleaned = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
    return cleaned || fallback;
}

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

/**
 * 递归深拷贝并物理剔除一切敏感凭据 / 连接配置键，同时收集被剔除的键路径。
 */
function deepStripSecrets(value, path = '', stripped = [], depth = 0) {
    if (depth > 20 || value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map((item, i) => deepStripSecrets(item, `${path}[${i}]`, stripped, depth + 1));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        const nextPath = path ? `${path}.${key}` : key;
        if (!SAFE_KEY_ALLOWLIST.has(key) && BANNED_SECRET_KEY_RE.test(key)) {
            if (val !== '' && val !== null && val !== undefined) {
                stripped.push(nextPath);
            }
            continue;
        }
        out[key] = deepStripSecrets(val, nextPath, stripped, depth + 1);
    }
    return out;
}

function syncCheckboxEl(id, checked) {
    if (typeof document === 'undefined') return;
    const box = document.getElementById(id);
    if (!box || box.type !== 'checkbox') return;
    if (Boolean(box.checked) !== Boolean(checked)) {
        box.checked = Boolean(checked);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
    }
}

function syncSelectEl(id, value) {
    if (typeof document === 'undefined') return;
    const sel = document.getElementById(id);
    if (!sel || sel.tagName !== 'SELECT') return;
    const next = String(value ?? '');
    if (sel.value !== next && [...sel.options].some(o => o.value === next)) {
        sel.value = next;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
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

function sanitizeNodeTypeSchema(rawSchema, path, errors, stripped) {
    if (!Array.isArray(rawSchema)) {
        errors.push({ code: 'invalid_schema', path, message: '记忆图结构模板（schema）必须是数组。' });
        return null;
    }
    if (rawSchema.length > PRESET_PACK_LIMITS.maxNodeTypes) {
        errors.push({
            code: 'schema_too_large',
            path,
            message: `记忆图节点类型数量超出上限（最多 ${PRESET_PACK_LIMITS.maxNodeTypes} 类）。`,
        });
        return null;
    }
    const out = [];
    const seenIds = new Set();
    for (let i = 0; i < rawSchema.length; i++) {
        const entry = rawSchema[i];
        const itemPath = `${path}[${i}]`;
        if (!isPlainObject(entry)) {
            errors.push({ code: 'invalid_schema_item', path: itemPath, message: '记忆图节点类型项必须是对象。' });
            return null;
        }
        const id = trimStr(entry.id, 48);
        if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
            errors.push({ code: 'invalid_schema_id', path: `${itemPath}.id`, message: `节点类型 ID 不合法：${id || '(空)'}` });
            return null;
        }
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        const cleanEntry = deepStripSecrets(entry, itemPath, stripped);
        cleanEntry.id = id;
        if (Array.isArray(cleanEntry.columns) && cleanEntry.columns.length > PRESET_PACK_LIMITS.maxColumnsPerType) {
            errors.push({
                code: 'too_many_columns',
                path: `${itemPath}.columns`,
                message: `节点类型 ${id} 的字段列数超过上限（最多 ${PRESET_PACK_LIMITS.maxColumnsPerType} 列）。`,
            });
            return null;
        }
        out.push(cleanEntry);
    }
    return out;
}

function validateMemoryPayload(raw, path, errors, warnings, stripped) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '记忆图配置（payload）必须是对象。' });
        return null;
    }
    deepStripSecrets(raw, path, stripped);
    const out = {};
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.autoExtractionEnabled === 'boolean') out.autoExtractionEnabled = raw.autoExtractionEnabled;
    if (typeof raw.autoCompressionEnabled === 'boolean') out.autoCompressionEnabled = raw.autoCompressionEnabled;
    if (typeof raw.recallEnabled === 'boolean') out.recallEnabled = raw.recallEnabled;

    if (raw.cadence !== undefined) {
        if (!isPlainObject(raw.cadence)) {
            errors.push({ code: 'invalid_cadence', path: `${path}.cadence`, message: '记忆节奏配置（cadence）必须是对象。' });
            return null;
        }
        const c = raw.cadence;
        const cadence = {
            updateEvery: clampInt(c.updateEvery, 1, 50, 2),
            extractBatchTurns: clampInt(c.extractBatchTurns, 1, 50, 2),
            extractContextTurns: clampInt(c.extractContextTurns, 0, 32, 2),
            extractExcludeRecentTurns: clampInt(c.extractExcludeRecentTurns, 0, 50, 0),
            llmVisibleRecentMessages: clampInt(c.llmVisibleRecentMessages, 0, 200, 5),
        };
        if (cadence.llmVisibleRecentMessages > 0
            && cadence.llmVisibleRecentMessages < (cadence.updateEvery + cadence.extractExcludeRecentTurns)) {
            warnings.push('记忆图可见楼层略小于提取周期，已建议注意防可见性空洞（高楼层可能尚未提取就被隐藏）。');
        }
        out.cadence = cadence;
    }

    if (raw.extractMode !== undefined) {
        const m = String(raw.extractMode || '').trim().toLowerCase();
        if (!VALID_MEMORY_EXTRACT_MODES.has(m)) {
            errors.push({ code: 'invalid_extract_mode', path: `${path}.extractMode`, message: `不支持的提取模式：${raw.extractMode}` });
            return null;
        }
        out.extractMode = m;
    }
    if (typeof raw.extractConcurrent === 'boolean') out.extractConcurrent = raw.extractConcurrent;
    if (typeof raw.extractIncludeWorldInfo === 'boolean') out.extractIncludeWorldInfo = raw.extractIncludeWorldInfo;

    if (raw.recallMethod !== undefined) {
        const rm = String(raw.recallMethod || '').trim().toLowerCase();
        if (!VALID_MEMORY_RECALL_METHODS.has(rm)) {
            errors.push({ code: 'invalid_recall_method', path: `${path}.recallMethod`, message: `不支持的召回方式：${raw.recallMethod}` });
            return null;
        }
        out.recallMethod = rm;
    }
    if (typeof raw.recallIncludeWorldInfo === 'boolean') out.recallIncludeWorldInfo = raw.recallIncludeWorldInfo;
    if (raw.recallMaxIterations !== undefined) out.recallMaxIterations = clampInt(raw.recallMaxIterations, 2, 6, 3);
    if (raw.recallQueryMessages !== undefined) out.recallQueryMessages = clampInt(raw.recallQueryMessages, 0, 64, 2);
    if (raw.recallInjectPosition !== undefined) out.recallInjectPosition = clampInt(raw.recallInjectPosition, 0, 10, 1);
    if (raw.recallInjectDepth !== undefined) out.recallInjectDepth = clampInt(raw.recallInjectDepth, 0, 100, 4);
    if (raw.recallInjectRole !== undefined) out.recallInjectRole = clampInt(raw.recallInjectRole, 0, 4, 0);
    if (typeof raw.ragUseRerank === 'boolean') out.ragUseRerank = raw.ragUseRerank;
    if (typeof raw.ragUseQueryRewrite === 'boolean') out.ragUseQueryRewrite = raw.ragUseQueryRewrite;
    if (raw.vectorTopK !== undefined) out.vectorTopK = clampInt(raw.vectorTopK, 1, 100, 20);
    if (raw.hybridMaxResults !== undefined) out.hybridMaxResults = clampInt(raw.hybridMaxResults, 1, 100, 15);
    if (raw.persistentInjectionMaxSeqDistance !== undefined) {
        out.persistentInjectionMaxSeqDistance = clampInt(raw.persistentInjectionMaxSeqDistance, 0, 1000, 0);
    }

    if (raw.schema !== undefined) {
        const schema = sanitizeNodeTypeSchema(raw.schema, `${path}.schema`, errors, stripped);
        if (!schema) return null;
        out.schema = schema;
    }

    if (raw.tagFilter !== undefined) {
        if (!isPlainObject(raw.tagFilter)) {
            errors.push({ code: 'invalid_tag_filter', path: `${path}.tagFilter`, message: '标签过滤配置（tagFilter）必须是对象。' });
            return null;
        }
        out.tagFilter = {
            enabled: raw.tagFilter.enabled !== false,
            mirrorPrompt: raw.tagFilter.mirrorPrompt !== false,
            black: trimStr(raw.tagFilter.black, 1000),
            white: trimStr(raw.tagFilter.white, 1000),
            profileName: trimStr(raw.tagFilter.profileName, 40),
        };
    }

    if (raw.prompts !== undefined) {
        if (!isPlainObject(raw.prompts)) {
            errors.push({ code: 'invalid_prompts', path: `${path}.prompts`, message: '记忆图提示词（prompts）必须是对象。' });
            return null;
        }
        const prompts = {};
        for (const k of MEMORY_PROMPT_KEYS) {
            if (typeof raw.prompts[k] !== 'string') continue;
            const text = raw.prompts[k];
            if (text.length > PRESET_PACK_LIMITS.maxPromptLen) {
                errors.push({ code: 'prompt_too_long', path: `${path}.prompts.${k}`, message: `提示词 ${k} 超出长度上限。` });
                return null;
            }
            if (k === 'extractTemplate' && text.trim() && (!text.includes('{{nodes}}') || !text.includes('{{edges}}'))) {
                errors.push({
                    code: 'missing_template_markers',
                    path: `${path}.prompts.extractTemplate`,
                    message: '提取模板（extractTemplate）必须保留 {{nodes}} 与 {{edges}} 占位符。',
                });
                return null;
            }
            prompts[k] = text;
        }
        if (Object.keys(prompts).length > 0) {
            out.prompts = prompts;
        }
    }

    if (isPlainObject(raw.presetBindings)) {
        const pb = {};
        for (const k of ['extract', 'recall', 'ragRewrite', 'request']) {
            const ref = sanitizeFeaturePresetRef(raw.presetBindings[k]);
            if (ref) pb[k] = ref;
        }
        if (Object.keys(pb).length > 0) out.presetBindings = pb;
    }

    if (Object.keys(out).length === 0) {
        errors.push({ code: 'empty_memory_payload', path, message: '记忆图预设包不包含任何有效配置项。' });
        return null;
    }
    return out;
}

function validateOrchestratorPayload(raw, path, errors, _warnings, stripped) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '编排配置（payload）必须是对象。' });
        return null;
    }
    const mode = String(raw.executionMode || '').trim().toLowerCase();
    if (!VALID_ORCH_MODES.has(mode)) {
        errors.push({
            code: 'invalid_orch_mode',
            path: `${path}.executionMode`,
            message: `编排运行模式不合法（仅支持 loop / director / agenda / plan_execute / pipeline）：${raw.executionMode || '(空)'}`,
        });
        return null;
    }
    const out = { executionMode: mode };
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.singleAgentModeEnabled === 'boolean') out.singleAgentModeEnabled = raw.singleAgentModeEnabled;
    if (typeof raw.pauseMemoryAutoTasks === 'boolean') out.pauseMemoryAutoTasks = raw.pauseMemoryAutoTasks;
    if (typeof raw.activePresetId === 'string' && raw.activePresetId.trim()) {
        out.activePresetId = trimStr(raw.activePresetId, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    }

    if (raw.presetEntry !== undefined) {
        if (!isPlainObject(raw.presetEntry)) {
            errors.push({ code: 'invalid_orch_entry', path: `${path}.presetEntry`, message: '编排方案主体（presetEntry）必须是对象。' });
            return null;
        }
        const cleanedEntry = deepStripSecrets(raw.presetEntry, `${path}.presetEntry`, stripped);
        const serializedBytes = byteLengthUtf8(JSON.stringify(cleanedEntry));
        if (serializedBytes > PRESET_PACK_LIMITS.maxOrchEntryBytes) {
            errors.push({ code: 'orch_entry_too_large', path: `${path}.presetEntry`, message: '编排方案主体体积超出安全上限。' });
            return null;
        }
        out.presetEntry = cleanedEntry;
    }

    if (raw.runtime !== undefined) {
        if (!isPlainObject(raw.runtime)) {
            errors.push({ code: 'invalid_orch_runtime', path: `${path}.runtime`, message: '编排运行参数（runtime）必须是对象。' });
            return null;
        }
        const rt = {};
        for (const k of ORCH_RUNTIME_BOOL_KEYS) {
            if (typeof raw.runtime[k] === 'boolean') rt[k] = raw.runtime[k];
        }
        for (const [k, bounds] of Object.entries(ORCH_RUNTIME_INT_BOUNDS)) {
            if (raw.runtime[k] !== undefined) {
                rt[k] = clampInt(raw.runtime[k], bounds.min, bounds.max, bounds.min);
            }
        }
        if (typeof raw.runtime.capsuleCustomInstruction === 'string' && raw.runtime.capsuleCustomInstruction.length <= PRESET_PACK_LIMITS.maxPromptLen) {
            rt.capsuleCustomInstruction = raw.runtime.capsuleCustomInstruction;
        }
        if (Object.keys(rt).length > 0) out.runtime = rt;
    }

    if (isPlainObject(raw.presetBindings)) {
        const pb = {};
        const llmNode = sanitizeFeaturePresetRef(raw.presetBindings.llmNode);
        if (llmNode) pb.llmNode = llmNode;
        if (Object.keys(pb).length > 0) out.presetBindings = pb;
    }

    return out;
}

function validateSearchPayload(raw, path, errors, _warnings, stripped) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '联网搜索配置（payload）必须是对象。' });
        return null;
    }
    deepStripSecrets(raw, path, stripped);
    const out = {};
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.preRequestEnabled === 'boolean') out.preRequestEnabled = raw.preRequestEnabled;
    if (typeof raw.functionCalling === 'boolean') out.functionCalling = raw.functionCalling;
    if (raw.provider !== undefined) {
        const provider = String(raw.provider || '').trim().toLowerCase();
        if (!VALID_SEARCH_PROVIDERS.has(provider)) {
            errors.push({ code: 'invalid_search_provider', path: `${path}.provider`, message: `不支持的搜索引擎：${raw.provider}` });
            return null;
        }
        out.provider = provider;
    }
    if (raw.maxResults !== undefined) out.maxResults = clampInt(raw.maxResults, 1, 20, 5);
    if (raw.snippetLength !== undefined) out.snippetLength = clampInt(raw.snippetLength, 100, 4000, 600);
    if (isPlainObject(raw.presetBindings)) {
        const pb = {};
        const agent = sanitizeFeaturePresetRef(raw.presetBindings.agent);
        if (agent) pb.agent = agent;
        if (Object.keys(pb).length > 0) out.presetBindings = pb;
    }
    if (Object.keys(out).length === 0) {
        errors.push({ code: 'empty_search_payload', path, message: '联网搜索预设包不包含有效配置项。' });
        return null;
    }
    return out;
}

function validateImagePayload(raw, path, errors, _warnings, stripped) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '画图画室配置（payload）必须是对象。' });
        return null;
    }
    deepStripSecrets(raw, path, stripped);
    const out = {};
    for (const k of ['enabled', 'autoGenerate', 'interactiveMode', 'functionTool', 'wandVisible', 'commandVisible']) {
        if (typeof raw[k] === 'boolean') out[k] = raw[k];
    }
    if (typeof raw.stylePreset === 'string') out.stylePreset = trimStr(raw.stylePreset, 80);
    if (typeof raw.promptPrefix === 'string') out.promptPrefix = trimStr(raw.promptPrefix, 4000);
    if (typeof raw.negativePrompt === 'string') out.negativePrompt = trimStr(raw.negativePrompt, 4000);
    if (Object.keys(out).length === 0) {
        errors.push({ code: 'empty_image_payload', path, message: '画图画室预设包不包含有效配置项。' });
        return null;
    }
    return out;
}

const MODULE_VALIDATORS = {
    memory: validateMemoryPayload,
    orchestrator: validateOrchestratorPayload,
    search: validateSearchPayload,
    image: validateImagePayload,
};

function validateBundlePayload(raw, path, errors, warnings, stripped) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '总体预设包（payload）必须是对象。' });
        return null;
    }
    if (!isPlainObject(raw.modules)) {
        errors.push({ code: 'missing_modules', path: `${path}.modules`, message: '总体预设包缺少 modules 字段。' });
        return null;
    }
    const modules = {};
    for (const modKind of BUNDLE_MODULE_KINDS) {
        if (raw.modules[modKind] === undefined || raw.modules[modKind] === null) continue;
        const validated = MODULE_VALIDATORS[modKind](raw.modules[modKind], `${path}.modules.${modKind}`, errors, warnings, stripped);
        if (!validated) return null;
        modules[modKind] = validated;
    }
    const features = {};
    if (isPlainObject(raw.features)) {
        for (const modKind of BUNDLE_MODULE_KINDS) {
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
export function summarizePresetPack(pack) {
    const items = [];
    const describeMemory = (m) => {
        const parts = [];
        if (m.cadence) {
            parts.push(`每 ${m.cadence.updateEvery} 轮提取`);
            parts.push(m.cadence.llmVisibleRecentMessages > 0 ? `保留最近 ${m.cadence.llmVisibleRecentMessages} 楼` : '不隐藏旧楼层');
        }
        if (Array.isArray(m.schema)) parts.push(`${m.schema.length} 类记忆结构`);
        if (m.tagFilter) parts.push(m.tagFilter.enabled ? '标签过滤已开启' : '标签过滤已暂停');
        if (m.recallMethod) parts.push(`召回：${m.recallMethod.toUpperCase()}`);
        return parts.join(' · ') || '记忆图参数配置';
    };
    const describeOrch = (o) => {
        const modeMap = {
            loop: '轻量循环助手 (Loop)',
            director: '导演剧场 (Director)',
            agenda: '议程协作 (Agenda)',
            plan_execute: '计划执行',
            pipeline: '流水线编排',
        };
        const parts = [modeMap[o.executionMode] || o.executionMode];
        if (o.presetEntry?.name) parts.push(`方案「${o.presetEntry.name}」`);
        if (o.pauseMemoryAutoTasks) parts.push('自动暂停记忆图重复任务防双跑');
        return parts.join(' · ');
    };
    const describeSearch = (s) => {
        if (s.enabled === false && s.preRequestEnabled !== true) return '关闭联网搜索';
        const pMap = { ddg: '免密搜索 (DDG)', tavily: 'Tavily 精准搜索', serper: 'Serper', brave: 'Brave', searxng: 'SearXNG', jina: 'Jina', custom: '自定义' };
        return `${pMap[s.provider] || s.provider || '已启用'}${s.functionCalling ? ' · 联动函数调用' : ''}`;
    };
    const describeImage = (img) => {
        if (img.enabled === false) return '关闭自动插图';
        const parts = ['画图画室配置'];
        if (img.autoGenerate) parts.push('自动生成插图');
        if (img.stylePreset) parts.push(`画风：${img.stylePreset}`);
        return parts.join(' · ');
    };

    if (pack.kind === 'bundle') {
        const mods = pack.payload?.modules || {};
        const feats = pack.payload?.features || {};
        if (mods.memory) items.push({ kind: 'memory', text: describeMemory(mods.memory) });
        else if (typeof feats.memory === 'boolean') items.push({ kind: 'memory', text: feats.memory ? '开启记忆图' : '关闭记忆图' });
        if (mods.orchestrator) items.push({ kind: 'orchestrator', text: describeOrch(mods.orchestrator) });
        else if (typeof feats.orchestrator === 'boolean') items.push({ kind: 'orchestrator', text: feats.orchestrator ? '开启编排增强' : '关闭编排增强' });
        if (mods.search) items.push({ kind: 'search', text: describeSearch(mods.search) });
        else if (typeof feats.search === 'boolean') items.push({ kind: 'search', text: feats.search ? '开启联网搜索' : '关闭联网搜索' });
        if (mods.image) items.push({ kind: 'image', text: describeImage(mods.image) });
        else if (typeof feats.image === 'boolean') items.push({ kind: 'image', text: feats.image ? '开启画图画室' : '关闭画图画室' });
    } else if (pack.kind === 'memory') {
        items.push({ kind: 'memory', text: describeMemory(pack.payload) });
    } else if (pack.kind === 'orchestrator') {
        items.push({ kind: 'orchestrator', text: describeOrch(pack.payload) });
    } else if (pack.kind === 'search') {
        items.push({ kind: 'search', text: describeSearch(pack.payload) });
    } else if (pack.kind === 'image') {
        items.push({ kind: 'image', text: describeImage(pack.payload) });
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
export function validatePresetPack(rawInput, { expectedKind = null } = {}) {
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
    if (!PRESET_PACK_KINDS.includes(kind)) {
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
        payload = validateBundlePayload(obj.payload, 'payload', errors, warnings, strippedSecretKeys);
    } else {
        payload = MODULE_VALIDATORS[kind](obj.payload, 'payload', errors, warnings, strippedSecretKeys);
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

    if (expectedKind && PRESET_PACK_KINDS.includes(expectedKind) && expectedKind !== kind) {
        if (expectedKind === 'bundle') {
            // 在首页总体入口拖入单模块包：放行并清晰标注真实 kind
            routedFromSingleKind = true;
        } else if (kind === 'bundle' && payload.modules?.[expectedKind]) {
            // 在单模块入口拖入总体包：自动拆出对应模块，同时筛选附带该模块引用的功能预设
            const singlePayload = payload.modules[expectedKind];
            const singleFeaturePresets = filterFeaturePresetsForSingleModule(expectedKind, singlePayload, featurePresets);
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
            const labelMap = { bundle: '总体整包', memory: '记忆图', orchestrator: '编排增强', search: '联网搜索', image: '画图画室' };
            return {
                ok: false,
                errors: [{
                    code: 'kind_mismatch',
                    path: 'kind',
                    message: `这是一个「${labelMap[kind] || kind}」预设包，不包含「${labelMap[expectedKind] || expectedKind}」配置，请到对应页面或奶人版首页导入。`,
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
        summary: summarizePresetPack(finalPack),
        warnings,
        strippedSecretKeys,
        extractedFromBundle,
        routedFromSingleKind,
    };
}

// ---------------------------------------------------------------------------
// 从当前宿主上下文白名单提取构建规范预设包
// ---------------------------------------------------------------------------

function extractMemoryPayloadFromCtx(ctx, stripped) {
    const ext = ctx?.extensionSettings || {};
    const mg = ext.memory_graph || {};
    const lens = ext.memory_lens || {};
    const out = {
        enabled: Boolean(mg.enabled),
        autoExtractionEnabled: mg.autoExtractionEnabled !== false,
        autoCompressionEnabled: mg.autoCompressionEnabled !== false,
        recallEnabled: mg.recallEnabled !== false,
        cadence: {
            updateEvery: clampInt(mg.updateEvery, 1, 50, 2),
            extractBatchTurns: clampInt(mg.extractBatchTurns, 1, 50, 2),
            extractContextTurns: clampInt(mg.extractContextTurns, 0, 32, 2),
            extractExcludeRecentTurns: clampInt(mg.extractExcludeRecentTurns, 0, 50, 0),
            llmVisibleRecentMessages: clampInt(
                mg.llmVisibleRecentMessages === undefined || mg.llmVisibleRecentMessages === null || mg.llmVisibleRecentMessages === ''
                    ? 5
                    : mg.llmVisibleRecentMessages,
                0,
                200,
                5,
            ),
        },
        extractMode: VALID_MEMORY_EXTRACT_MODES.has(String(mg.extractMode || '').toLowerCase())
            ? String(mg.extractMode).toLowerCase()
            : 'oneshot',
        extractConcurrent: Boolean(mg.extractConcurrent),
        extractIncludeWorldInfo: mg.extractIncludeWorldInfo !== false,
        recallMethod: VALID_MEMORY_RECALL_METHODS.has(String(mg.recallMethod || '').toLowerCase())
            ? String(mg.recallMethod).toLowerCase()
            : 'llm',
        recallIncludeWorldInfo: mg.recallIncludeWorldInfo !== false,
        recallMaxIterations: clampInt(mg.recallMaxIterations, 2, 6, 3),
        recallQueryMessages: clampInt(mg.recallQueryMessages, 0, 64, 2),
        recallInjectPosition: clampInt(mg.recallInjectPosition, 0, 10, 1),
        recallInjectDepth: clampInt(mg.recallInjectDepth, 0, 100, 4),
        recallInjectRole: clampInt(mg.recallInjectRole, 0, 4, 0),
        ragUseRerank: Boolean(mg.ragUseRerank),
        ragUseQueryRewrite: Boolean(mg.ragUseQueryRewrite),
        vectorTopK: clampInt(mg.vectorTopK, 1, 100, 20),
        hybridMaxResults: clampInt(mg.hybridMaxResults, 1, 100, 15),
        persistentInjectionMaxSeqDistance: clampInt(mg.persistentInjectionMaxSeqDistance, 0, 1000, 0),
    };

    if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length > 0) {
        out.schema = deepStripSecrets(mg.nodeTypeSchema.slice(0, PRESET_PACK_LIMITS.maxNodeTypes), 'memory.schema', stripped);
    }

    const rawTf = lens.tagFilter;
    if (isPlainObject(rawTf)) {
        const presets = Array.isArray(rawTf.presets) ? rawTf.presets : [];
        const cur = presets.find(p => p && p.id === rawTf.active) || presets[0] || {};
        out.tagFilter = {
            enabled: rawTf.enabled !== false,
            mirrorPrompt: rawTf.mirrorPrompt !== false,
            black: trimStr(cur.black ?? 'think, thinking', 1000),
            white: trimStr(cur.white ?? '', 1000),
            profileName: trimStr(cur.name ?? '', 40),
        };
    } else {
        out.tagFilter = {
            enabled: true,
            mirrorPrompt: true,
            black: 'think, thinking',
            white: '',
            profileName: '',
        };
    }

    const prompts = {};
    for (const k of MEMORY_PROMPT_KEYS) {
        if (typeof mg[k] === 'string' && mg[k].trim()) {
            prompts[k] = mg[k];
        }
    }
    if (Object.keys(prompts).length > 0) {
        out.prompts = prompts;
    }
    const presetBindings = {};
    const extractRef = sanitizeFeaturePresetRef(mg.extractPresetName);
    const recallRef = sanitizeFeaturePresetRef(mg.recallPresetName);
    const ragRewriteRef = sanitizeFeaturePresetRef(mg.ragRewriteLlmPresetName);
    const requestRef = sanitizeFeaturePresetRef(mg.requestLlmPresetName);
    if (extractRef) presetBindings.extract = extractRef;
    if (recallRef) presetBindings.recall = recallRef;
    if (ragRewriteRef) presetBindings.ragRewrite = ragRewriteRef;
    if (requestRef) presetBindings.request = requestRef;
    if (Object.keys(presetBindings).length > 0) {
        out.presetBindings = presetBindings;
    }
    return out;
}

function extractOrchestratorPayloadFromCtx(ctx, stripped) {
    const ext = ctx?.extensionSettings || {};
    const orch = ext.orchestrator || {};
    const mg = ext.memory_graph || {};
    const rawMode = String(orch.executionMode || 'loop').trim().toLowerCase();
    const executionMode = VALID_ORCH_MODES.has(rawMode) ? rawMode : 'loop';
    const activePresetId = trimStr(orch.activePresetIds?.[executionMode] || '', 64);

    const modeLib = isPlainObject(orch.presetLibraries?.[executionMode]) ? orch.presetLibraries[executionMode] : {};
    const rawEntry = (activePresetId && isPlainObject(modeLib[activePresetId]))
        ? modeLib[activePresetId]
        : Object.values(modeLib).find(v => isPlainObject(v)) || null;

    const pauseMemoryAutoTasks = executionMode === 'director'
        && Boolean(mg.enabled)
        && mg.autoExtractionEnabled === false
        && mg.autoCompressionEnabled === false
        && mg.recallEnabled === false;

    const out = {
        enabled: Boolean(orch.enabled),
        executionMode,
        singleAgentModeEnabled: Boolean(orch.singleAgentModeEnabled),
        pauseMemoryAutoTasks,
    };
    if (activePresetId) out.activePresetId = activePresetId;
    if (rawEntry) {
        out.presetEntry = deepStripSecrets(rawEntry, 'orchestrator.presetEntry', stripped);
    }

    const runtime = {};
    for (const k of ORCH_RUNTIME_BOOL_KEYS) {
        if (typeof orch[k] === 'boolean') runtime[k] = orch[k];
    }
    for (const [k, bounds] of Object.entries(ORCH_RUNTIME_INT_BOUNDS)) {
        if (orch[k] !== undefined && orch[k] !== null && orch[k] !== '') {
            runtime[k] = clampInt(orch[k], bounds.min, bounds.max, bounds.min);
        }
    }
    if (typeof orch.capsuleCustomInstruction === 'string' && orch.capsuleCustomInstruction.trim()) {
        runtime.capsuleCustomInstruction = orch.capsuleCustomInstruction;
    }
    if (Object.keys(runtime).length > 0) {
        out.runtime = runtime;
    }
    const llmNodeRef = sanitizeFeaturePresetRef(orch.llmNodePresetName);
    if (llmNodeRef) {
        out.presetBindings = { llmNode: llmNodeRef };
    }
    return out;
}

function extractSearchPayloadFromCtx(ctx) {
    const ext = ctx?.extensionSettings || {};
    const st = ext.search_tools || {};
    const rawProvider = String(st.provider || 'ddg').trim().toLowerCase();
    const provider = VALID_SEARCH_PROVIDERS.has(rawProvider) ? rawProvider : 'ddg';
    const out = {
        enabled: Boolean(st.enabled),
        preRequestEnabled: Boolean(st.preRequestEnabled),
        provider,
        functionCalling: Boolean(ctx?.chatCompletionSettings?.function_calling),
        maxResults: clampInt(st.maxResults, 1, 20, 5),
        snippetLength: clampInt(st.snippetLength, 100, 4000, 600),
    };
    const agentRef = sanitizeFeaturePresetRef(st.agentPresetName);
    if (agentRef) {
        out.presetBindings = { agent: agentRef };
    }
    return out;
}

function extractImagePayloadFromCtx(ctx) {
    const ext = ctx?.extensionSettings || {};
    const sd = ext.sd || {};
    const illus = sd.illustration || {};
    const out = {
        enabled: Boolean(illus.enabled),
        autoGenerate: Boolean(illus.autoGenerate),
        interactiveMode: Boolean(sd.interactive_mode),
        functionTool: Boolean(sd.function_tool),
        wandVisible: Boolean(sd.wand_visible),
        commandVisible: Boolean(sd.command_visible),
    };
    if (typeof sd.style === 'string' && sd.style.trim()) out.stylePreset = trimStr(sd.style, 80);
    if (typeof sd.prompt_prefix === 'string' && sd.prompt_prefix.trim()) out.promptPrefix = trimStr(sd.prompt_prefix, 4000);
    if (typeof sd.negative_prompt === 'string' && sd.negative_prompt.trim()) out.negativePrompt = trimStr(sd.negative_prompt, 4000);
    return out;
}

function collectRefsFromModulePayload(modKind, modPayload) {
    const refs = [];
    const seen = new Set();
    const add = (r) => {
        const name = String(r ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) return;
        const lower = name.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        refs.push(name);
    };
    if (!isPlainObject(modPayload)) return refs;
    if (isPlainObject(modPayload.presetBindings)) {
        for (const v of Object.values(modPayload.presetBindings)) add(v);
    }
    if (modKind === 'orchestrator' && isPlainObject(modPayload.presetEntry)) {
        for (const r of collectOrchEntryPresetRefs(modPayload.presetEntry)) add(r);
    }
    return refs;
}

function filterFeaturePresetsForSingleModule(modKind, modPayload, featurePresets) {
    if (!isPlainObject(featurePresets)) return null;
    const needed = new Set(collectRefsFromModulePayload(modKind, modPayload).map(r => r.toLowerCase()));
    if (needed.size === 0) return null;
    const filtered = {};
    for (const [k, v] of Object.entries(featurePresets)) {
        if (needed.has(k.toLowerCase())) filtered[k] = v;
    }
    return Object.keys(filtered).length > 0 ? filtered : null;
}

function collectPackFeaturePresetRefs(safeKind, payload) {
    const refs = [];
    const seen = new Set();
    const add = (r) => {
        const name = String(r ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) return;
        const lower = name.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        refs.push(name);
    };
    if (safeKind === 'bundle') {
        add(payload?.auxiliaryPreset);
        add(payload?.workbenchPreset);
        const mods = payload?.modules || {};
        for (const [mk, mp] of Object.entries(mods)) {
            for (const r of collectRefsFromModulePayload(mk, mp)) add(r);
        }
    } else {
        for (const r of collectRefsFromModulePayload(safeKind, payload)) add(r);
    }
    return refs;
}

/**
 * 预览导出当前配置时将自动附带的自定义 OpenAI 功能预设名列表（不含官方内置预设，也不含主聊天预设）。
 */
export function listReferencedFeaturePresetsForExport(ctx, { kind = 'bundle', includeModules = null } = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = PRESET_PACK_KINDS.includes(kind) ? kind : 'bundle';
    const picked = safeKind === 'bundle'
        ? (Array.isArray(includeModules) && includeModules.length
            ? includeModules.filter(k => BUNDLE_MODULE_KINDS.includes(k))
            : [...BUNDLE_MODULE_KINDS])
        : [safeKind];
    const mods = safeKind === 'bundle' ? [...picked, 'workbench'] : picked;
    let orchEntry = null;
    if (picked.includes('orchestrator')) {
        const orch = liveCtx.extensionSettings?.orchestrator || {};
        const rawMode = String(orch.executionMode || 'loop').trim().toLowerCase();
        const mode = VALID_ORCH_MODES.has(rawMode) ? rawMode : 'loop';
        const activeId = trimStr(orch.activePresetIds?.[mode] || '', 64);
        const modeLib = isPlainObject(orch.presetLibraries?.[mode]) ? orch.presetLibraries[mode] : {};
        orchEntry = (activeId && isPlainObject(modeLib[activeId]))
            ? modeLib[activeId]
            : Object.values(modeLib).find(v => isPlainObject(v)) || null;
    }
    return collectReferencedFeaturePresetNamesFromContext(liveCtx, {
        includeGlobal: safeKind === 'bundle',
        modules: mods,
        orchPresetEntry: orchEntry,
    });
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
} = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = PRESET_PACK_KINDS.includes(kind) ? kind : 'bundle';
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

    let payload;
    if (safeKind === 'bundle') {
        const picked = Array.isArray(includeModules) && includeModules.length
            ? includeModules.filter(k => BUNDLE_MODULE_KINDS.includes(k))
            : [...BUNDLE_MODULE_KINDS];
        const modules = {};
        const features = {};
        for (const modKind of picked) {
            if (modKind === 'memory') {
                modules.memory = extractMemoryPayloadFromCtx(liveCtx, stripped);
                features.memory = Boolean(modules.memory.enabled);
            } else if (modKind === 'orchestrator') {
                modules.orchestrator = extractOrchestratorPayloadFromCtx(liveCtx, stripped);
                features.orchestrator = Boolean(modules.orchestrator.enabled);
            } else if (modKind === 'search') {
                modules.search = extractSearchPayloadFromCtx(liveCtx);
                features.search = Boolean(modules.search.enabled || modules.search.preRequestEnabled);
            } else if (modKind === 'image') {
                modules.image = extractImagePayloadFromCtx(liveCtx);
                features.image = Boolean(
                    modules.image.enabled
                    || modules.image.interactiveMode
                    || modules.image.functionTool
                    || modules.image.wandVisible
                    || modules.image.commandVisible,
                );
            }
        }
        payload = { features, modules };
        const auxRef = sanitizeFeaturePresetRef(liveCtx.extensionSettings?.connectionManager?.auxiliaryPreset);
        if (auxRef) payload.auxiliaryPreset = auxRef;
        const wbRef = sanitizeFeaturePresetRef(liveCtx.extensionSettings?.workbench?.ai?.default?.preset);
        if (wbRef) payload.workbenchPreset = wbRef;
    } else if (safeKind === 'memory') {
        payload = extractMemoryPayloadFromCtx(liveCtx, stripped);
    } else if (safeKind === 'orchestrator') {
        payload = extractOrchestratorPayloadFromCtx(liveCtx, stripped);
    } else if (safeKind === 'search') {
        payload = extractSearchPayloadFromCtx(liveCtx);
    } else {
        payload = extractImagePayloadFromCtx(liveCtx);
    }

    const referencedNames = collectPackFeaturePresetRefs(safeKind, payload);
    const bundledFeaturePresets = buildFeaturePresetsMapSync(liveCtx, referencedNames, preloadedFeaturePresets);

    const candidate = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind: safeKind,
        meta: safeMeta,
        payload,
        ...(Object.keys(bundledFeaturePresets).length > 0 ? { featurePresets: bundledFeaturePresets } : {}),
    };
    const checked = validatePresetPack(candidate, { expectedKind: safeKind });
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

function applyMemoryPayload(ctx, m, nameMap = {}) {
    const ext = ensureObj(ctx, 'extensionSettings');
    const mg = ensureObj(ext, 'memory_graph');
    if (typeof m.enabled === 'boolean') {
        mg.enabled = m.enabled;
        syncCheckboxEl('memory_graph_drawer_enabled', m.enabled);
    }
    if (typeof m.autoExtractionEnabled === 'boolean') mg.autoExtractionEnabled = m.autoExtractionEnabled;
    if (typeof m.autoCompressionEnabled === 'boolean') mg.autoCompressionEnabled = m.autoCompressionEnabled;
    if (typeof m.recallEnabled === 'boolean') mg.recallEnabled = m.recallEnabled;

    if (m.cadence) {
        mg.updateEvery = m.cadence.updateEvery;
        mg.extractBatchTurns = m.cadence.extractBatchTurns;
        mg.extractContextTurns = m.cadence.extractContextTurns;
        mg.extractExcludeRecentTurns = m.cadence.extractExcludeRecentTurns;
        mg.llmVisibleRecentMessages = m.cadence.llmVisibleRecentMessages;
    }

    for (const k of [
        'extractMode', 'extractConcurrent', 'extractIncludeWorldInfo',
        'recallMethod', 'recallIncludeWorldInfo', 'recallMaxIterations',
        'recallQueryMessages', 'recallInjectPosition', 'recallInjectDepth',
        'recallInjectRole', 'ragUseRerank', 'ragUseQueryRewrite',
        'vectorTopK', 'hybridMaxResults', 'persistentInjectionMaxSeqDistance',
    ]) {
        if (m[k] !== undefined) mg[k] = m[k];
    }

    if (Array.isArray(m.schema)) {
        mg.nodeTypeSchema = JSON.parse(JSON.stringify(m.schema));
    }

    if (m.prompts && isPlainObject(m.prompts)) {
        for (const k of MEMORY_PROMPT_KEYS) {
            if (typeof m.prompts[k] === 'string') {
                mg[k] = m.prompts[k];
            }
        }
    }

    if (m.tagFilter) {
        const lens = ensureObj(ext, 'memory_lens');
        const rawTf = isPlainObject(lens.tagFilter) ? lens.tagFilter : {
            enabled: true,
            active: 'default',
            presets: [{ id: 'default', name: '默认配置', black: 'think, thinking', white: '' }],
            mirrorPrompt: true,
        };
        const presets = Array.isArray(rawTf.presets) && rawTf.presets.length
            ? rawTf.presets
            : [{ id: 'default', name: '默认配置', black: 'think, thinking', white: '' }];
        const activeId = presets.some(p => p && p.id === rawTf.active) ? rawTf.active : presets[0].id;
        const target = presets.find(p => p && p.id === activeId) || presets[0];
        target.black = m.tagFilter.black;
        target.white = m.tagFilter.white;
        if (m.tagFilter.profileName) target.name = m.tagFilter.profileName;
        lens.tagFilter = {
            enabled: m.tagFilter.enabled,
            active: activeId,
            presets,
            mirrorPrompt: m.tagFilter.mirrorPrompt,
        };
        try {
            globalThis.dispatchEvent?.(new CustomEvent(TAG_FILTER_CHANGED_EVENT));
        } catch { /* ignore */ }
    }

    if (isPlainObject(m.presetBindings)) {
        const mapField = [
            ['extract', 'extractPresetName'],
            ['recall', 'recallPresetName'],
            ['ragRewrite', 'ragRewriteLlmPresetName'],
            ['request', 'requestLlmPresetName'],
        ];
        for (const [srcKey, dstKey] of mapField) {
            if (!m.presetBindings[srcKey]) continue;
            const mapped = remapPresetRef(m.presetBindings[srcKey], nameMap);
            if (isApplicableFeaturePresetRef(ctx, mapped)) {
                mg[dstKey] = mapped;
            }
        }
    }
}

function applyOrchestratorPayload(ctx, o, packMeta, nameMap = {}) {
    const ext = ensureObj(ctx, 'extensionSettings');
    const orch = ensureObj(ext, 'orchestrator');
    const mode = o.executionMode;
    orch.enabled = typeof o.enabled === 'boolean' ? o.enabled : true;
    orch.executionMode = mode;
    if (typeof o.singleAgentModeEnabled === 'boolean') {
        orch.singleAgentModeEnabled = o.singleAgentModeEnabled;
    }
    syncCheckboxEl('orchestrator_drawer_enabled', orch.enabled);

    const libs = ensureObj(orch, 'presetLibraries');
    const modeLib = ensureObj(libs, mode);
    const activeIds = ensureObj(orch, 'activePresetIds');

    if (o.presetEntry && isPlainObject(o.presetEntry)) {
        // 写入独立社区槽位，永不覆盖内置 default / default-full
        const safeSlotId = `pack-${slugifyId(packMeta?.id || packMeta?.name || 'custom', 'custom').replace(/[^a-z0-9_-]/g, '').slice(0, 32)}`;
        const entryCopy = JSON.parse(JSON.stringify(o.presetEntry));
        remapOrchEntryPresetRefsInPlace(entryCopy, nameMap);
        entryCopy.id = safeSlotId;
        entryCopy.name = trimStr(packMeta?.name || entryCopy.name, 40) || '导入方案';
        modeLib[safeSlotId] = entryCopy;
        activeIds[mode] = safeSlotId;
    } else if (o.activePresetId) {
        activeIds[mode] = o.activePresetId;
    }

    if (o.runtime && isPlainObject(o.runtime)) {
        for (const [k, v] of Object.entries(o.runtime)) {
            orch[k] = v;
        }
    }

    if (o.pauseMemoryAutoTasks) {
        const mg = ensureObj(ext, 'memory_graph');
        mg.enabled = true;
        mg.autoExtractionEnabled = false;
        mg.autoCompressionEnabled = false;
        mg.recallEnabled = false;
        syncCheckboxEl('memory_graph_drawer_enabled', true);
    }

    if (isPlainObject(o.presetBindings) && o.presetBindings.llmNode) {
        const mapped = remapPresetRef(o.presetBindings.llmNode, nameMap);
        if (isApplicableFeaturePresetRef(ctx, mapped)) {
            orch.llmNodePresetName = mapped;
        }
    }
}

function applySearchPayload(ctx, s, nameMap = {}) {
    const ext = ensureObj(ctx, 'extensionSettings');
    const st = ensureObj(ext, 'search_tools');
    if (typeof s.enabled === 'boolean') {
        st.enabled = s.enabled;
        syncCheckboxEl('search_tools_enabled', s.enabled);
    }
    if (typeof s.preRequestEnabled === 'boolean') st.preRequestEnabled = s.preRequestEnabled;
    if (s.provider) {
        st.provider = s.provider;
        syncSelectEl('search_tools_provider', s.provider);
    }
    if (s.maxResults !== undefined) st.maxResults = s.maxResults;
    if (s.snippetLength !== undefined) st.snippetLength = s.snippetLength;
    if (typeof s.functionCalling === 'boolean') {
        if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
            ctx.chatCompletionSettings.function_calling = s.functionCalling;
        }
        syncCheckboxEl('openai_function_calling', s.functionCalling);
    }
    if (isPlainObject(s.presetBindings) && s.presetBindings.agent) {
        const mapped = remapPresetRef(s.presetBindings.agent, nameMap);
        if (isApplicableFeaturePresetRef(ctx, mapped)) {
            st.agentPresetName = mapped;
        }
    }
}

function applyImagePayload(ctx, img) {
    const ext = ensureObj(ctx, 'extensionSettings');
    const sd = ensureObj(ext, 'sd');
    const illus = ensureObj(sd, 'illustration');
    if (typeof img.enabled === 'boolean') {
        illus.enabled = img.enabled;
        syncCheckboxEl('sd_illustration_enabled', img.enabled);
    }
    if (typeof img.autoGenerate === 'boolean') {
        illus.autoGenerate = img.autoGenerate;
        syncCheckboxEl('sd_illustration_auto_generate', img.autoGenerate);
    }
    const flagMap = {
        interactiveMode: SD_FLAGS[0],
        functionTool: SD_FLAGS[1],
        wandVisible: SD_FLAGS[2],
        commandVisible: SD_FLAGS[3],
    };
    for (const [key, [prop, domId]] of Object.entries(flagMap)) {
        if (typeof img[key] === 'boolean') {
            sd[prop] = img[key];
            syncCheckboxEl(domId, img[key]);
        }
    }
    if (typeof img.stylePreset === 'string') sd.style = img.stylePreset;
    if (typeof img.promptPrefix === 'string') sd.prompt_prefix = img.promptPrefix;
    if (typeof img.negativePrompt === 'string') sd.negative_prompt = img.negativePrompt;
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
    const checked = validatePresetPack(pack);
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || '预设包校验失败。');
    }
    const valid = checked.pack;
    // 第一步：将随包附带的 Luker 功能预设安全入库（严格 select: false 不动主聊天预设，撞名自动避让并返回 nameMap）
    const presetInstall = await installBundledFeaturePresets(liveCtx, valid.featurePresets);
    const nameMap = presetInstall.nameMap;
    let emitOrch = false;

    if (valid.kind === 'bundle') {
        const mods = valid.payload.modules || {};
        const feats = valid.payload.features || {};
        if (mods.memory) {
            applyMemoryPayload(liveCtx, {
                ...mods.memory,
                ...(typeof feats.memory === 'boolean' ? { enabled: feats.memory } : {}),
            }, nameMap);
        } else if (typeof feats.memory === 'boolean') {
            const mg = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'memory_graph');
            mg.enabled = feats.memory;
            syncCheckboxEl('memory_graph_drawer_enabled', feats.memory);
        }

        if (mods.orchestrator) {
            applyOrchestratorPayload(liveCtx, {
                ...mods.orchestrator,
                ...(typeof feats.orchestrator === 'boolean' ? { enabled: feats.orchestrator } : {}),
            }, valid.meta, nameMap);
            emitOrch = true;
        } else if (typeof feats.orchestrator === 'boolean') {
            const orch = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'orchestrator');
            orch.enabled = feats.orchestrator;
            syncCheckboxEl('orchestrator_drawer_enabled', feats.orchestrator);
            emitOrch = true;
        }

        if (mods.search) {
            applySearchPayload(liveCtx, {
                ...mods.search,
                ...(typeof feats.search === 'boolean' && mods.search.enabled === undefined ? { enabled: feats.search } : {}),
            }, nameMap);
        } else if (typeof feats.search === 'boolean') {
            const st = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'search_tools');
            st.enabled = feats.search;
            if (!feats.search) st.preRequestEnabled = false;
            syncCheckboxEl('search_tools_enabled', feats.search);
        }

        if (mods.image) {
            applyImagePayload(liveCtx, {
                ...mods.image,
                ...(typeof feats.image === 'boolean' && mods.image.enabled === undefined ? { enabled: feats.image } : {}),
            });
        } else if (typeof feats.image === 'boolean') {
            applyImagePayload(liveCtx, {
                enabled: feats.image,
                autoGenerate: feats.image,
                ...(feats.image ? {} : { interactiveMode: false, functionTool: false, wandVisible: false, commandVisible: false }),
            });
        }

        if (valid.payload.auxiliaryPreset) {
            const mappedAux = remapPresetRef(valid.payload.auxiliaryPreset, nameMap);
            if (isApplicableFeaturePresetRef(liveCtx, mappedAux)) {
                const cmApi = liveCtx.getExtensionApi?.('connection-manager');
                const ext = ensureObj(liveCtx, 'extensionSettings');
                const cm = ensureObj(ext, 'connectionManager');
                if (typeof cmApi?.setAuxiliaryConfig === 'function') {
                    const res = await cmApi.setAuxiliaryConfig({ presetName: mappedAux });
                    if (!res || res.ok !== false) cm.auxiliaryPreset = mappedAux;
                } else {
                    cm.auxiliaryPreset = mappedAux;
                }
            }
        }
        if (valid.payload.workbenchPreset) {
            const mappedWb = remapPresetRef(valid.payload.workbenchPreset, nameMap);
            if (isApplicableFeaturePresetRef(liveCtx, mappedWb)) {
                const wb = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'workbench');
                const ai = ensureObj(wb, 'ai');
                const def = ensureObj(ai, 'default');
                def.preset = mappedWb;
            }
        }
    } else if (valid.kind === 'memory') {
        applyMemoryPayload(liveCtx, valid.payload, nameMap);
    } else if (valid.kind === 'orchestrator') {
        applyOrchestratorPayload(liveCtx, valid.payload, valid.meta, nameMap);
        emitOrch = true;
    } else if (valid.kind === 'search') {
        applySearchPayload(liveCtx, valid.payload, nameMap);
    } else if (valid.kind === 'image') {
        applyImagePayload(liveCtx, valid.payload);
    }

    setActiveCustomPackId(liveCtx, valid.kind, valid.meta.id, { silent: true });

    if (typeof liveCtx.workbench?.saveSettingsChecked === 'function') {
        await liveCtx.workbench.saveSettingsChecked(liveCtx);
    } else {
        liveCtx.saveSettingsDebounced?.();
    }

    try {
        if (liveCtx.eventSource && liveCtx.eventTypes?.SETTINGS_UPDATED) {
            liveCtx.eventSource.emit?.(liveCtx.eventTypes.SETTINGS_UPDATED);
        }
        if (emitOrch && liveCtx.eventSource) {
            liveCtx.eventSource.emit?.(ORCH_CONFIG_CHANGED_EVENT);
        }
    } catch { /* ignore event errors */ }

    registry?.notify?.();
    liveCtx.workbench?.notify?.();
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
    liveCtx.workbench?.notify?.();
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
    liveCtx.workbench?.notify?.();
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
    const prefixMap = {
        bundle: '整包',
        memory: '记忆图',
        orchestrator: '编排',
        search: '搜索',
        image: '画室',
    };
    const prefix = prefixMap[pack?.kind] || '预设';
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
