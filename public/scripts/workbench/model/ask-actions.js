// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 「问问（Ask）」安全可改动作引擎（零跨插件导入）：
//   - 对话期间模型仅通过 `wb_propose_changes` 提交待确认修改提议，绝不在后台静默写盘；
//   - 前端展示清晰的修改前后摘要清单，用户勾选并点击「一键应用」后才真正写入；
//   - 执行前先跑前置只读预检，执行中途任意一步异常立即触发全链路原子回滚，应用后随时可一键无损撤回。

import { isAnyBuiltinPresetRefSyntax, isBuiltinPresetRef } from '../../lib/builtin-presets.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../lib/openai-preset-fields.js';
import { i18n, i18nFormat } from '../i18n.js';
import {
    SIMPLE_PRESET_BUNDLES,
    applyMemoryQuickTier,
    applyOrchQuickTier,
    applySdQuickTier,
    applySearchSimplePreset,
    applySimplePresetBundle,
    applyTagFilterMode,
    describeCustomCombo,
    hasStatusbarTagFiltered,
    matchMemoryQuickTier,
    matchOrchQuickTier,
    matchSdQuickTier,
    matchSearchSimplePreset,
    matchSimplePresetBundle,
    nearestSimplePresetBundle,
    persistAndNotify,
    syncCheckboxEl,
} from '../simple-presets.js';
import {
    ALL_MODULE_SETTING_PATHS,
    MODULE_SETTING_PATHS,
    captureSettingPaths,
    checkSimpleSetupHealth,
    diffSettingCaptures,
    revertSettingChanges,
    sameSettingState,
    syncModuleDomControls,
} from './setting-paths.js';

const VALID_BUNDLE_IDS = new Set(SIMPLE_PRESET_BUNDLES.map(b => b.id));
const VALID_MEMORY_TIERS = new Set(['off', 'light', 'balanced', 'fine']);
const VALID_FILTER_MODES = new Set(['think-only', 'think-and-ui', 'off']);
const VALID_SEARCH_TIERS = new Set(['off', 'free-auto', 'pro-key']);
const VALID_SD_TIERS = new Set(['off', 'manual-studio', 'auto-illustrate']);
const VALID_ORCH_TIERS = new Set(['off', 'light-guide', 'director-standard', 'director-memory']);

const ALL_VALID_TIERS = Object.freeze([
    ...new Set([
        ...VALID_MEMORY_TIERS,
        ...VALID_SEARCH_TIERS,
        ...VALID_SD_TIERS,
        ...VALID_ORCH_TIERS,
    ]),
]);

const VALID_CHAT_BOOL_KEYS = new Set([
    'function_calling',
    'stream_openai',
    'show_thoughts',
]);
const VALID_CHAT_NUM_BOUNDS = Object.freeze({
    temperature: { min: 0, max: 2 },
    openai_max_tokens: { min: 64, max: 65536 },
    openai_max_context: { min: 512, max: 2000000 },
});
/** 逻辑键名到 `oai_settings`（`ctx.chatCompletionSettings`）真实运行时键名映射。 */
const CHAT_RUNTIME_KEY_MAP = Object.freeze({
    temperature: 'temp_openai',
});
function resolveChatRuntimeKey(key) {
    return Object.hasOwn(CHAT_RUNTIME_KEY_MAP, key) ? CHAT_RUNTIME_KEY_MAP[key] : key;
}
const ALL_VALID_CHAT_KEYS = Object.freeze([
    ...VALID_CHAT_BOOL_KEYS,
    ...Object.keys(VALID_CHAT_NUM_BOUNDS),
]);

export const ASK_ACTION_KINDS = Object.freeze([
    'apply_bundle',
    'set_memory_tier',
    'set_memory_tag_filter',
    'set_search_tier',
    'set_sd_tier',
    'set_orch_tier',
    'set_chat_option',
    'set_auxiliary_model',
    'toggle_regex',
    'toggle_world_entry',
    'toggle_preset_entry',
]);

/** 供 `askTools` 注册的结构化修改提议工具定义。 */
export function buildAskProposeToolDef() {
    return {
        type: 'function',
        function: {
            name: 'wb_propose_changes',
            description: 'Propose concrete, safe one-click setting or entry fixes for the user to review and apply with one click. Nothing is written until the user clicks Apply. IMPORTANT: Only include parameters relevant to each item\'s kind — NEVER pass null or empty string for unused optional fields. Call wb_propose_changes before wb_answer and verify stagedCount > 0.',
            parameters: {
                type: 'object',
                properties: {
                    actions: {
                        type: 'array',
                        description: 'Ordered list of proposed changes (1 to 8 items). Omit unused optional properties on each item.',
                        items: {
                            type: 'object',
                            properties: {
                                kind: {
                                    type: 'string',
                                    enum: [...ASK_ACTION_KINDS],
                                    description: 'Action type: apply_bundle (out-of-the-box setup bundle), set_memory_tier (off/light/balanced/fine), set_memory_tag_filter (think-only/think-and-ui/off or extra_tags), set_search_tier (off/free-auto/pro-key), set_sd_tier (off/manual-studio/auto-illustrate), set_orch_tier (off/light-guide/director-standard/director-memory), set_chat_option (function_calling/stream_openai/show_thoughts/temperature/openai_max_tokens/openai_max_context), set_auxiliary_model (background helper profile/preset), toggle_regex (enable/disable a global/character/preset regex script), toggle_world_entry (enable/disable a lorebook entry or append trigger keys), toggle_preset_entry (enable/disable a prompt entry in active editable preset).',
                                },
                                bundle_id: {
                                    type: 'string',
                                    enum: [...VALID_BUNDLE_IDS],
                                    description: 'Required ONLY when kind is apply_bundle. Omit otherwise.',
                                },
                                tier: {
                                    type: 'string',
                                    enum: [...ALL_VALID_TIERS],
                                    description: 'Required ONLY for set_memory_tier (off/light/balanced/fine), set_search_tier (off/free-auto/pro-key), set_sd_tier (off/manual-studio/auto-illustrate), or set_orch_tier (off/light-guide/director-standard/director-memory). Omit otherwise.',
                                },
                                filter_mode: {
                                    type: 'string',
                                    enum: ['think-only', 'think-and-ui', 'off'],
                                    description: 'For set_memory_tag_filter only. Omit otherwise.',
                                },
                                extra_tags: {
                                    type: 'string',
                                    description: 'For set_memory_tag_filter only: comma-separated extra XML/HTML tags to ignore (e.g. "ooc, status"). Omit otherwise.',
                                },
                                key: {
                                    type: 'string',
                                    enum: [...ALL_VALID_CHAT_KEYS],
                                    description: 'Required ONLY when kind is set_chat_option. Omit otherwise.',
                                },
                                bool_value: {
                                    type: 'boolean',
                                    description: 'Boolean target value for boolean set_chat_option or toggle_* actions. Omit otherwise.',
                                },
                                num_value: {
                                    type: 'number',
                                    description: 'Numeric target value for numeric set_chat_option (temperature, openai_max_tokens, openai_max_context). Omit otherwise.',
                                },
                                profile_name: {
                                    type: 'string',
                                    description: 'For set_auxiliary_model: connection profile name (empty string = follow main chat). Omit otherwise.',
                                },
                                preset_name: {
                                    type: 'string',
                                    description: 'For set_auxiliary_model: optional auxiliary override preset name. Omit otherwise.',
                                },
                                script_id: {
                                    type: 'string',
                                    description: 'For toggle_regex: regex script id from wb_read_regex. Omit otherwise.',
                                },
                                script_name: {
                                    type: 'string',
                                    description: 'For toggle_regex: regex script name. Omit otherwise.',
                                },
                                scope: {
                                    type: 'string',
                                    enum: ['global', 'character', 'preset'],
                                    description: 'For toggle_regex (default global). Omit otherwise.',
                                },
                                book: {
                                    type: 'string',
                                    description: 'For toggle_world_entry: world book name. Omit otherwise.',
                                },
                                uid: {
                                    type: 'integer',
                                    description: 'For toggle_world_entry: integer entry uid. Omit otherwise.',
                                },
                                add_keys: {
                                    type: 'array',
                                    items: { type: 'string' },
                                    description: 'For toggle_world_entry: optional trigger keywords to append. Omit otherwise.',
                                },
                                identifier: {
                                    type: 'string',
                                    description: 'For toggle_preset_entry: prompt entry identifier or exact name. Omit otherwise.',
                                },
                                reason: {
                                    type: 'string',
                                    description: 'Short plain-Chinese explanation (1 sentence) of why this change helps.',
                                },
                            },
                            required: ['kind'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['actions'],
                additionalProperties: false,
            },
        },
    };
}

function cleanStr(v, max = 120) {
    return String(v ?? '').trim().slice(0, max);
}

/** 严格白名单规范化模型返回的动作列表，剔除一切不合法项。 */
export function normalizeProposedActions(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const kind = cleanStr(raw.kind, 40);
        const reason = cleanStr(raw.reason, 160);
        let normalized = null;

        if (kind === 'apply_bundle' && VALID_BUNDLE_IDS.has(cleanStr(raw.bundle_id))) {
            normalized = { kind, bundle_id: cleanStr(raw.bundle_id) };
        } else if (kind === 'set_memory_tier' && VALID_MEMORY_TIERS.has(cleanStr(raw.tier))) {
            normalized = { kind, tier: cleanStr(raw.tier) };
        } else if (kind === 'set_memory_tag_filter') {
            const mode = cleanStr(raw.filter_mode);
            const extraTokens = parseExtraTagTokens(cleanStr(raw.extra_tags, 200));
            const extra = extraTokens.join(', ');
            if (VALID_FILTER_MODES.has(mode) || extra) {
                normalized = {
                    kind,
                    ...(VALID_FILTER_MODES.has(mode) ? { filter_mode: mode } : {}),
                    ...(extra ? { extra_tags: extra } : {}),
                };
            }
        } else if (kind === 'set_search_tier' && VALID_SEARCH_TIERS.has(cleanStr(raw.tier))) {
            normalized = { kind, tier: cleanStr(raw.tier) };
        } else if (kind === 'set_sd_tier' && VALID_SD_TIERS.has(cleanStr(raw.tier))) {
            normalized = { kind, tier: cleanStr(raw.tier) };
        } else if (kind === 'set_orch_tier' && VALID_ORCH_TIERS.has(cleanStr(raw.tier))) {
            normalized = { kind, tier: cleanStr(raw.tier) };
        } else if (kind === 'set_chat_option') {
            const key = cleanStr(raw.key, 48);
            if (VALID_CHAT_BOOL_KEYS.has(key) && typeof raw.bool_value === 'boolean') {
                normalized = { kind, key, bool_value: raw.bool_value };
            } else if (
                Object.hasOwn(VALID_CHAT_NUM_BOUNDS, key)
                && raw.num_value !== null
                && raw.num_value !== ''
                && Number.isFinite(Number(raw.num_value))
            ) {
                const { min, max } = VALID_CHAT_NUM_BOUNDS[key];
                const clamped = Math.min(max, Math.max(min, Number(raw.num_value)));
                normalized = {
                    kind,
                    key,
                    num_value: key === 'temperature' ? Math.round(clamped * 100) / 100 : Math.round(clamped),
                };
            }
        } else if (
            kind === 'set_auxiliary_model'
            && (typeof raw.profile_name === 'string' || typeof raw.preset_name === 'string')
        ) {
            normalized = {
                kind,
                ...(typeof raw.profile_name === 'string' ? { profile_name: cleanStr(raw.profile_name, 80) } : {}),
                ...(typeof raw.preset_name === 'string' ? { preset_name: cleanStr(raw.preset_name, 80) } : {}),
            };
        } else if (kind === 'toggle_regex' && typeof raw.bool_value === 'boolean' && (cleanStr(raw.script_id) || cleanStr(raw.script_name))) {
            const scope = ['global', 'character', 'preset'].includes(cleanStr(raw.scope)) ? cleanStr(raw.scope) : 'global';
            normalized = {
                kind,
                scope,
                script_id: cleanStr(raw.script_id, 80),
                script_name: cleanStr(raw.script_name, 80),
                bool_value: raw.bool_value,
            };
        } else if (
            kind === 'toggle_world_entry'
            && cleanStr(raw.book)
            && raw.uid !== null
            && raw.uid !== ''
            && Number.isInteger(Number(raw.uid))
        ) {
            const addKeys = Array.isArray(raw.add_keys)
                ? raw.add_keys.map(k => cleanStr(k, 48)).filter(Boolean).slice(0, 12)
                : [];
            if (typeof raw.bool_value === 'boolean' || addKeys.length > 0) {
                normalized = {
                    kind,
                    book: cleanStr(raw.book, 80),
                    uid: Number(raw.uid),
                    ...(typeof raw.bool_value === 'boolean' ? { bool_value: raw.bool_value } : {}),
                    ...(addKeys.length ? { add_keys: addKeys } : {}),
                };
            }
        } else if (kind === 'toggle_preset_entry' && cleanStr(raw.identifier) && typeof raw.bool_value === 'boolean') {
            normalized = {
                kind,
                identifier: cleanStr(raw.identifier, 80),
                bool_value: raw.bool_value,
            };
        }

        if (normalized) {
            out.push({
                id: `act_${out.length + 1}`,
                ...normalized,
                ...(reason ? { reason } : {}),
            });
        }
        if (out.length >= 8) break;
    }
    return out;
}

const MEMORY_TIER_LABELS = {
    off: () => i18n('Off (Simple)'),
    light: () => i18n('Light & thrifty'),
    balanced: () => i18n('Balanced (Recommended)'),
    fine: () => i18n('Fine tracking'),
    managed: () => i18n('Managed by Orchestration'),
    custom: () => i18n('Custom cadence'),
};

const FILTER_MODE_LABELS = {
    'think-only': () => i18n('Only strip thinking'),
    'think-and-ui': () => i18n('Strip thinking & status bars'),
    off: () => i18n('No tag filter'),
};

const SEARCH_TIER_LABELS = {
    off: () => i18n('Off (Simple)'),
    'free-auto': () => i18n('Ready-to-use free search'),
    'pro-key': () => i18n('High-quality search (API key)'),
    custom: () => i18n('Custom advanced search'),
};

const SD_TIER_LABELS = {
    off: () => i18n('Off (Simple)'),
    'manual-studio': () => i18n('Manual studio anytime'),
    'auto-illustrate': () => i18n('Auto-illustrate story'),
};

const ORCH_TIER_LABELS = {
    off: () => i18n('Off (Simple)'),
    'light-guide': () => i18n('Light Story Guide'),
    'director-standard': () => i18n('Standard Director Stage'),
    'director-memory': () => i18n('Auto Memory Director'),
    custom: () => i18n('Custom advanced orchestration'),
};

const CHAT_OPTION_LABELS = {
    function_calling: () => i18n('Function Calling'),
    stream_openai: () => i18n('Streaming output'),
    show_thoughts: () => i18n('Show model thinking'),
    temperature: () => i18n('Sampling temperature'),
    openai_max_tokens: () => i18n('Max reply tokens'),
    openai_max_context: () => i18n('Max context tokens'),
};

const REGEX_SCOPE_LABELS = {
    global: () => i18n('Global'),
    character: () => i18n('Character-scoped'),
    preset: () => i18n('Preset-scoped'),
};

/**
 * 用与修改卡片完全相同的识别函数与文案生成「当前档位」摘要，随概况发给模型，
 * 保证 AI 文字与卡片读的是同一份状态。
 */
export function simpleStateSummary(ctx) {
    if (!ctx?.extensionSettings) return null;
    const ext = ctx.extensionSettings;
    const near = nearestSimplePresetBundle(ctx);
    const bundle = near ? SIMPLE_PRESET_BUNDLES.find(b => b.id === near.id) : null;
    const bundleText = !bundle
        ? i18n('Custom setup')
        : (near.exact ? bundle.title() : `${i18n('Custom setup')}（${describeCustomCombo(ctx)}）`);
    const mem = matchMemoryQuickTier(ctx);
    const search = matchSearchSimplePreset(ext.search_tools);
    const sd = matchSdQuickTier(ctx);
    const orch = matchOrchQuickTier(ctx);
    return {
        开箱方案: bundleText,
        记忆图: MEMORY_TIER_LABELS[mem]?.() || mem,
        记忆图标签过滤: ext.memory_lens?.tagFilter?.enabled === false
            ? FILTER_MODE_LABELS.off()
            : (hasStatusbarTagFiltered(ext) ? FILTER_MODE_LABELS['think-and-ui']() : FILTER_MODE_LABELS['think-only']()),
        联网搜索: SEARCH_TIER_LABELS[search]?.() || search,
        画图: SD_TIER_LABELS[sd]?.() || sd,
        编排: ORCH_TIER_LABELS[orch]?.() || orch,
        函数调用: ctx.chatCompletionSettings?.function_calling ? i18n('On') : i18n('Off'),
    };
}

/** 生成单条待确认修改提议的可读描述与前后值对比。 */
export function describeAskAction(action, ctx = null) {
    if (!action || typeof action !== 'object') {
        return { title: '', detail: '', ws: 'other' };
    }
    const kind = action.kind;
    if (kind === 'apply_bundle') {
        const curId = ctx ? matchSimplePresetBundle(ctx) : '';
        const curBundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === curId);
        const nextBundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === action.bundle_id);
        const curText = curBundle ? curBundle.title() : i18n('Custom setup');
        const nextText = nextBundle ? nextBundle.title() : action.bundle_id;
        return {
            title: i18nFormat('Apply preset bundle "${0}"', nextText),
            detail: `${curText} → ${nextText}`,
            ws: nextBundle?.tone || 'preset',
        };
    }
    if (kind === 'set_memory_tier') {
        const cur = ctx ? matchMemoryQuickTier(ctx) : 'off';
        return {
            title: i18n('Update Memory Graph cadence'),
            detail: `${MEMORY_TIER_LABELS[cur]?.() || cur} → ${MEMORY_TIER_LABELS[action.tier]?.() || action.tier}`,
            ws: 'memory',
        };
    }
    if (kind === 'set_memory_tag_filter') {
        const parts = [];
        if (action.filter_mode) parts.push(FILTER_MODE_LABELS[action.filter_mode]?.() || action.filter_mode);
        if (action.extra_tags) parts.push(i18nFormat('Ignore tags: ${0}', action.extra_tags));
        return {
            title: i18n('Configure Memory Graph tag filter'),
            detail: parts.join(' · '),
            ws: 'memory',
        };
    }
    if (kind === 'set_search_tier') {
        const cur = matchSearchSimplePreset(ctx?.extensionSettings?.search_tools);
        return {
            title: i18n('Update Web Search mode'),
            detail: `${SEARCH_TIER_LABELS[cur]?.() || cur} → ${SEARCH_TIER_LABELS[action.tier]?.() || action.tier}`,
            ws: 'other',
        };
    }
    if (kind === 'set_sd_tier') {
        const cur = ctx ? matchSdQuickTier(ctx) : 'off';
        return {
            title: i18n('Update Drawing Studio mode'),
            detail: `${SD_TIER_LABELS[cur]?.() || cur} → ${SD_TIER_LABELS[action.tier]?.() || action.tier}`,
            ws: 'sd',
        };
    }
    if (kind === 'set_orch_tier') {
        const cur = ctx ? matchOrchQuickTier(ctx) : 'off';
        return {
            title: i18n('Update Orchestration mode'),
            detail: `${ORCH_TIER_LABELS[cur]?.() || cur} → ${ORCH_TIER_LABELS[action.tier]?.() || action.tier}`,
            ws: 'orch',
        };
    }
    if (kind === 'set_chat_option') {
        const label = CHAT_OPTION_LABELS[action.key]?.() || action.key;
        if (typeof action.bool_value === 'boolean') {
            const nextTxt = action.bool_value ? i18n('On') : i18n('Off');
            return {
                title: i18nFormat('Set ${0}', label),
                detail: `→ ${nextTxt}`,
                ws: 'preset',
            };
        }
        const runtimeKey = resolveChatRuntimeKey(action.key);
        const curVal = ctx?.chatCompletionSettings?.[runtimeKey];
        return {
            title: i18nFormat('Adjust ${0}', label),
            detail: curVal !== undefined ? `${curVal} → ${action.num_value}` : `→ ${action.num_value}`,
            ws: 'preset',
        };
    }
    if (kind === 'set_auxiliary_model') {
        const parts = [];
        if (action.profile_name !== undefined) {
            parts.push(action.profile_name || i18n('Follow current main chat model'));
        }
        if (action.preset_name !== undefined) {
            parts.push(action.preset_name || i18n('Built-in clean tool template'));
        }
        return {
            title: i18n('Set Background Helper AI'),
            detail: parts.join(' · '),
            ws: 'other',
        };
    }
    if (kind === 'toggle_regex') {
        const targetLabel = action.script_name || action.script_id;
        const scopeKey = action.scope || 'global';
        const scopeLabel = REGEX_SCOPE_LABELS[scopeKey]?.() || scopeKey;
        return {
            title: action.bool_value
                ? i18nFormat('Enable regex "${0}"', targetLabel)
                : i18nFormat('Disable regex "${0}"', targetLabel),
            detail: `${scopeLabel} · ${action.bool_value ? i18n('On') : i18n('Off')}`,
            ws: 'preset',
        };
    }
    if (kind === 'toggle_world_entry') {
        const parts = [];
        if (typeof action.bool_value === 'boolean') {
            parts.push(action.bool_value ? i18n('Enable entry') : i18n('Disable entry'));
        }
        if (action.add_keys?.length) {
            parts.push(i18nFormat('+ keywords: ${0}', action.add_keys.join(', ')));
        }
        return {
            title: i18nFormat('World book "${0}" #${1}', action.book, action.uid),
            detail: parts.join(' · '),
            ws: 'world',
        };
    }
    if (kind === 'toggle_preset_entry') {
        return {
            title: action.bool_value
                ? i18nFormat('Enable preset entry "${0}"', action.identifier)
                : i18nFormat('Disable preset entry "${0}"', action.identifier),
            detail: action.bool_value ? i18n('On') : i18n('Off'),
            ws: 'preset',
        };
    }
    return { title: kind, detail: '', ws: 'other' };
}

/** 与 memory-graph `tag-filter.js` 对齐的标签清洗：支持中文标签、`</tag>` 闭合写法与 `[time]` 方括号标签。 */
function parseExtraTagTokens(raw) {
    return String(raw || '')
        .split(/[,，\s]+/)
        .map((s) => {
            const trimmed = s.trim();
            if (!trimmed) return '';
            if (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(trimmed)) return trimmed;
            const stripped = trimmed.replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
            return stripped;
        })
        .filter(s => s && (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(s) || /^[\p{L}\p{N}_!:.-]+$/u.test(s)));
}

function appendExtraTagsToFilter(ext, extraTagsRaw, { preserveEnabled = false } = {}) {
    if (!ext.memory_lens || typeof ext.memory_lens !== 'object') ext.memory_lens = {};
    if (!ext.memory_lens.tagFilter || typeof ext.memory_lens.tagFilter !== 'object') {
        applyTagFilterMode(ext, preserveEnabled ? 'off' : 'think-only');
    }
    const tf = ext.memory_lens.tagFilter;
    if (!preserveEnabled) tf.enabled = true;
    if (!Array.isArray(tf.presets) || !tf.presets.length) {
        tf.presets = [{ id: 'default', name: i18n('Default'), black: 'think, thinking', white: '' }];
        tf.active = 'default';
    }
    const cur = tf.presets.find(p => p && p.id === tf.active) || tf.presets[0];
    const existing = String(cur.black || '')
        .split(/[,，\s]+/)
        .map(s => s.trim())
        .filter(Boolean);
    const seen = new Set(existing.map(s => s.toLowerCase()));
    const incoming = parseExtraTagTokens(extraTagsRaw);
    for (const token of incoming) {
        if (!seen.has(token.toLowerCase())) {
            seen.add(token.toLowerCase());
            existing.push(token);
        }
    }
    cur.black = existing.join(', ');
    try {
        globalThis.dispatchEvent?.(new CustomEvent('memory-lens:tagfilter'));
    } catch { /* ignore */ }
}

const CHAT_BOOL_DOM_IDS = Object.freeze({
    function_calling: 'openai_function_calling',
    stream_openai: 'stream_toggle',
    show_thoughts: 'openai_show_thoughts',
});

const CHAT_NUM_DOM_IDS = Object.freeze({
    temperature: ['temp_openai', 'temp_counter_openai'],
    temp_openai: ['temp_openai', 'temp_counter_openai'],
    openai_max_tokens: ['openai_max_tokens'],
    openai_max_context: ['openai_max_context', 'openai_max_context_counter'],
});

function syncChatOptionDom(key, value) {
    if (Object.hasOwn(CHAT_BOOL_DOM_IDS, key) && typeof value === 'boolean') {
        syncCheckboxEl(CHAT_BOOL_DOM_IDS[key], value);
        return;
    }
    if (Object.hasOwn(CHAT_NUM_DOM_IDS, key) && value !== undefined && Number.isFinite(Number(value))) {
        if (typeof document === 'undefined') return;
        const strVal = String(value);
        for (const id of CHAT_NUM_DOM_IDS[key]) {
            const el = document.getElementById(id);
            if (el && 'value' in el) {
                el.value = strVal;
            }
        }
    }
}

function resolveRegexTypeCode(ctx, scope) {
    const types = ctx.regex?.SCRIPT_TYPES || { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
    if (scope === 'character') return types.SCOPED;
    if (scope === 'preset') return types.PRESET;
    return types.GLOBAL;
}

function findRegexScript(scripts, act) {
    const list = Array.isArray(scripts) ? scripts : [];
    const needleId = String(act.script_id || '').trim();
    if (needleId) {
        const byId = list.find(s => String(s?.id || '') === needleId);
        if (byId) return byId;
    }
    const needleName = String(act.script_name || '').trim().toLowerCase();
    if (!needleName) return undefined;
    return list.find(s => String(s?.scriptName || '').trim().toLowerCase() === needleName);
}

/** 捕获当前正则作用域对应的可序列化目标身份，确保刷新或切卡/切预设后撤回精准落到原目标。 */
function captureRegexTarget(ctx, scope) {
    if (scope === 'character') {
        const ch = Array.isArray(ctx?.characters) ? ctx.characters[ctx.characterId] : null;
        const avatar = String(ch?.avatar || '').trim();
        return avatar ? { avatar } : null;
    }
    if (scope === 'preset') {
        const presetApiId = String(ctx?.mainApi || 'openai').trim() || 'openai';
        const pm = ctx?.getPresetManager?.(presetApiId);
        const presetName = String(pm?.getSelectedPresetName?.() || ctx?.presets?.getSelected?.(presetApiId)?.name || '').trim();
        return presetName ? { presetApiId, presetName } : null;
    }
    return null;
}

function findPresetOrderItem(body, identifierRaw, preferredCharId = null) {
    const prompts = Array.isArray(body?.prompts) ? body.prompts : [];
    const needle = String(identifierRaw || '').trim().toLowerCase();
    const promptHit = prompts.find(p => String(p?.identifier || '').toLowerCase() === needle
        || String(p?.name || '').trim().toLowerCase() === needle);
    const resolvedId = promptHit?.identifier || String(identifierRaw || '').trim();
    if (!resolvedId) return null;
    const groups = Array.isArray(body?.prompt_order) ? body.prompt_order : [];
    const orderGroup = (preferredCharId !== null
        ? groups.find(o => Number(o?.character_id) === Number(preferredCharId))
        : null)
        || groups.find(o => Number(o?.character_id) === 100001)
        || groups[0];
    const orderItem = (orderGroup?.order || []).find(o => o?.identifier === resolvedId);
    if (!promptHit?.identifier || !orderItem) return null;
    return {
        promptHit,
        orderGroup,
        orderItem,
    };
}

function cleanPresetForSave(ctx, body) {
    if (typeof ctx.openai?.stripPresetConnectionFields === 'function') {
        return ctx.openai.stripPresetConnectionFields(body);
    }
    return stripOpenAIConnectionFieldsFromPreset(body);
}

function samePresetIdentity(refA, refB) {
    if (!refA?.name || !refB?.name) return false;
    if (String(refA.name).trim().toLowerCase() !== String(refB.name).trim().toLowerCase()) return false;
    const kindA = refA.origin?.kind || 'global';
    const kindB = refB.origin?.kind || 'global';
    if (kindA !== kindB) return false;
    if (kindA === 'character') {
        return String(refA.origin?.avatar || '') === String(refB.origin?.avatar || '');
    }
    return true;
}

/**
 * 前置只读预检：在真正写入任何配置、正则、世界书或预设前校验所有目标均存在且可写，
 * 一旦发现非法项或只读内置预设，立即抛错零污染退出。
 */
const TIER_KIND_MODULE = Object.freeze({
    set_memory_tier: 'memory',
    set_search_tier: 'search_tools',
    set_sd_tier: 'sd',
    set_orch_tier: 'orch',
});

/** 方案失效自检不通过时拒绝套用，避免只生效一半。 */
function assertSetupHealthy(act, health) {
    if (act.kind === 'apply_bundle') {
        const res = health.bundles[act.bundle_id];
        if (res && !res.ok) {
            throw new Error(i18nFormat('This setup needs an update before it can be applied (missing: ${0})', res.missing.join(', ')));
        }
        return;
    }
    const moduleId = TIER_KIND_MODULE[act.kind];
    if (!moduleId || act.tier === 'off') return;
    const moduleIds = act.kind === 'set_orch_tier' && act.tier === 'director-memory' ? [moduleId, 'memory'] : [moduleId];
    const missing = moduleIds.flatMap(id => health.modules[id]?.missing || []);
    if (missing.length) {
        throw new Error(i18nFormat('This setup needs an update before it can be applied (missing: ${0})', [...new Set(missing)].join(', ')));
    }
}

async function preflightValidateActions(list, ctx) {
    const worldBookCache = new Map();
    const health = checkSimpleSetupHealth(ctx);

    for (const act of list) {
        if (act && typeof act === 'object') assertSetupHealthy(act, health);
        if (!act || typeof act !== 'object') {
            throw new Error(i18n('Operation failed'));
        }
        if (act.kind === 'apply_bundle') {
            if (!VALID_BUNDLE_IDS.has(act.bundle_id)) throw new Error(i18n('Unknown preset'));
            continue;
        }
        if (act.kind === 'set_memory_tier') {
            if (!VALID_MEMORY_TIERS.has(act.tier)) throw new Error(i18n('Operation failed'));
            continue;
        }
        if (act.kind === 'set_memory_tag_filter') {
            const extraTokens = act.extra_tags ? parseExtraTagTokens(act.extra_tags) : [];
            if (!act.filter_mode && !extraTokens.length) throw new Error(i18n('Operation failed'));
            if (act.filter_mode && !VALID_FILTER_MODES.has(act.filter_mode)) throw new Error(i18n('Operation failed'));
            continue;
        }
        if (act.kind === 'set_search_tier') {
            if (!VALID_SEARCH_TIERS.has(act.tier)) throw new Error(i18n('Operation failed'));
            continue;
        }
        if (act.kind === 'set_sd_tier') {
            if (!VALID_SD_TIERS.has(act.tier)) throw new Error(i18n('Operation failed'));
            continue;
        }
        if (act.kind === 'set_orch_tier') {
            if (!VALID_ORCH_TIERS.has(act.tier)) throw new Error(i18n('Operation failed'));
            continue;
        }
        if (act.kind === 'set_chat_option') {
            const isBool = VALID_CHAT_BOOL_KEYS.has(act.key) && typeof act.bool_value === 'boolean';
            const bounds = Object.hasOwn(VALID_CHAT_NUM_BOUNDS, act.key) ? VALID_CHAT_NUM_BOUNDS[act.key] : null;
            const isNum = Boolean(bounds)
                && typeof act.num_value === 'number'
                && Number.isFinite(act.num_value)
                && act.num_value >= bounds.min
                && act.num_value <= bounds.max;
            if (!isBool && !isNum) {
                throw new Error(i18n('Operation failed'));
            }
            continue;
        }
        if (act.kind === 'set_auxiliary_model') {
            if (act.profile_name === undefined && act.preset_name === undefined) {
                throw new Error(i18n('Operation failed'));
            }
            if (typeof act.profile_name === 'string' && act.profile_name) {
                const profiles = Array.isArray(ctx.extensionSettings?.connectionManager?.profiles)
                    ? ctx.extensionSettings.connectionManager.profiles
                    : null;
                if (profiles) {
                    const hit = profiles.find(p => String(p?.name || '').trim() === act.profile_name
                        && (!p.mode || p.mode === 'cc'));
                    if (!hit) {
                        throw new Error(i18nFormat('Profile "${0}" not found', act.profile_name));
                    }
                }
            }
            if (typeof act.preset_name === 'string' && act.preset_name) {
                const rawPreset = act.preset_name;
                if (isAnyBuiltinPresetRefSyntax(rawPreset)) {
                    if (!isBuiltinPresetRef(rawPreset)) {
                        throw new Error(i18nFormat('Preset "${0}" not found', rawPreset));
                    }
                } else if (rawPreset !== 'luker:current-preset') {
                    const allPresets = ctx.getPresetManager?.('openai')?.getAllPresets?.();
                    if (Array.isArray(allPresets) && !allPresets.includes(rawPreset)) {
                        throw new Error(i18nFormat('Preset "${0}" not found', rawPreset));
                    }
                }
            }
            continue;
        }
        if (act.kind === 'toggle_regex') {
            if (!ctx.regex?.getScriptsByType || !ctx.regex?.saveScriptsByType) {
                throw new Error(i18n('Regex interface is unavailable'));
            }
            if (act.scope === 'preset') {
                const regexTarget = captureRegexTarget(ctx, 'preset');
                if (regexTarget?.presetName && isAnyBuiltinPresetRefSyntax(regexTarget.presetName)) {
                    throw new Error(i18n('Built-in presets are read-only — save a copy first'));
                }
            }
            const typeCode = resolveRegexTypeCode(ctx, act.scope);
            const rawScripts = ctx.regex.getScriptsByType(typeCode, { allowedOnly: false }) || [];
            if (!findRegexScript(rawScripts, act)) {
                throw new Error(i18nFormat('Regex script "${0}" not found', act.script_name || act.script_id));
            }
            continue;
        }
        if (act.kind === 'toggle_world_entry') {
            if (typeof ctx.loadWorldInfo !== 'function' || typeof ctx.saveWorldInfo !== 'function') {
                throw new Error(i18n('World book interface is unavailable'));
            }
            let data = worldBookCache.get(act.book);
            if (!data) {
                data = await ctx.loadWorldInfo(act.book);
                if (!data || !data.entries || typeof data.entries !== 'object') {
                    throw new Error(i18nFormat('Could not read "${0}", so nothing was changed', act.book));
                }
                worldBookCache.set(act.book, data);
            }
            const entryKey = Object.keys(data.entries).find(k => Number(data.entries[k]?.uid) === Number(act.uid))
                ?? (data.entries[act.uid] ? String(act.uid) : '');
            if (!entryKey || !data.entries[entryKey]) {
                throw new Error(i18nFormat('Entry #${0} not found in "${1}"', act.uid, act.book));
            }
            continue;
        }
        if (act.kind === 'toggle_preset_entry') {
            const live = ctx.presets?.getLive?.('openai');
            const selectedRef = live?.ref || ctx.presets?.getSelected?.('openai');
            if (!live?.body || !selectedRef?.name || typeof ctx.presets?.save !== 'function') {
                throw new Error(i18n('No chat completion preset selected'));
            }
            if (isAnyBuiltinPresetRefSyntax(selectedRef.name)) {
                throw new Error(i18n('Built-in presets are read-only — save a copy first'));
            }
            if (!findPresetOrderItem(live.body, act.identifier)) {
                throw new Error(i18nFormat('Preset entry "${0}" not found', act.identifier));
            }
            continue;
        }
        throw new Error(i18n('Operation failed'));
    }
    return worldBookCache;
}

/** 每类配置型动作执行前后需要对比的设置路径。 */
const SETTING_PATHS_BY_KIND = Object.freeze({
    apply_bundle: ALL_MODULE_SETTING_PATHS,
    set_memory_tier: MODULE_SETTING_PATHS.memory,
    set_memory_tag_filter: Object.freeze(['ext:memory_lens.tagFilter']),
    set_search_tier: MODULE_SETTING_PATHS.search_tools,
    set_sd_tier: MODULE_SETTING_PATHS.sd,
    set_orch_tier: Object.freeze([...MODULE_SETTING_PATHS.orch, ...MODULE_SETTING_PATHS.memory]),
});

export const ASK_UNDO_KIND = 'ask-actions';
const UNDO_DATA_VERSION = 1;

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function readAuxBindings(ctx) {
    const cm = ctx?.extensionSettings?.connectionManager || {};
    return {
        profileName: String(cm.auxiliaryProfile || ''),
        presetName: String(cm.auxiliaryPreset || ''),
    };
}

async function writeAuxBindings(ctx, payload, registry) {
    const cmApi = ctx.getExtensionApi?.('connection-manager');
    if (typeof cmApi?.setAuxiliaryConfig === 'function') {
        const res = await cmApi.setAuxiliaryConfig(payload);
        if (res && res.ok === false) {
            throw new Error(res.error || i18n('Operation failed'));
        }
        return;
    }
    ctx.extensionSettings = ctx.extensionSettings || {};
    ctx.extensionSettings.connectionManager = ctx.extensionSettings.connectionManager || {};
    if (payload.profileName !== undefined) ctx.extensionSettings.connectionManager.auxiliaryProfile = payload.profileName;
    if (payload.presetName !== undefined) ctx.extensionSettings.connectionManager.auxiliaryPreset = payload.presetName;
    persistAndNotify(ctx, registry);
}

function findWorldEntryKey(data, uid) {
    if (!data || !data.entries || typeof data.entries !== 'object') return '';
    return Object.keys(data.entries).find(k => Number(data.entries[k]?.uid) === Number(uid))
        ?? (data.entries[uid] ? String(uid) : '');
}

function readLatestPresetBody(ctx, ref) {
    const curLive = ctx.presets?.getLive?.('openai');
    const curRef = curLive?.ref || ctx.presets?.getSelected?.('openai');
    if (curLive?.body && samePresetIdentity(curRef, ref)) {
        return cloneJson(curLive.body);
    }
    if (typeof ctx.presets?.getStored === 'function') {
        const storedSnap = ctx.presets.getStored(ref);
        if (storedSnap?.body) return cloneJson(storedSnap.body);
    }
    return null;
}

/**
 * 按可序列化的改动记录逐条写回「改前值」（刷新页面后同样可用）。
 * `force = false`：若某项在应用之后又被改过，保留后来的修改并计入 skipped；`force = true` 仅用于执行中途失败的原子回滚。
 * @returns {Promise<{ restored: number, skipped: number }>}
 */
export async function undoAskActionData(undoData, ctx, { registry = null, force = false } = {}) {
    if (!ctx || typeof ctx !== 'object') {
        throw new Error(i18n('Luker context is unavailable'));
    }
    const records = Array.isArray(undoData?.records) ? undoData.records : [];
    if (undoData?.version !== UNDO_DATA_VERSION) {
        throw new Error(i18n('This change was made in an earlier session and can no longer be undone here'));
    }
    if (!records.length) {
        return { restored: 0, skipped: 0 };
    }
    let restored = 0;
    let skipped = 0;
    let touchedSettings = false;
    const errors = [];

    for (const rec of [...records].reverse()) {
        try {
            if (rec?.type === 'settings') {
                const res = revertSettingChanges(ctx, rec.changes, { force });
                restored += res.restored;
                skipped += res.skipped.length;
                if (res.restored > 0) {
                    touchedSettings = true;
                    for (const change of rec.changes || []) {
                        if (String(change.path).startsWith('chat:') && !res.skipped.includes(change.path)) {
                            const key = String(change.path).slice(5);
                            const prev = change.before?.exists ? change.before.value : undefined;
                            syncChatOptionDom(key, Object.hasOwn(CHAT_BOOL_DOM_IDS, key) ? Boolean(prev) : prev);
                        }
                    }
                }
                continue;
            }
            if (rec?.type === 'aux') {
                const cur = readAuxBindings(ctx);
                if (!force && (cur.profileName !== rec.after.profileName || cur.presetName !== rec.after.presetName)) {
                    skipped++;
                    continue;
                }
                await writeAuxBindings(ctx, { ...rec.before }, registry);
                restored++;
                continue;
            }
            if (rec?.type === 'regex') {
                if (!ctx.regex?.getScriptsByType || !ctx.regex?.saveScriptsByType) {
                    throw new Error(i18n('Regex interface is unavailable'));
                }
                const targetOpts = rec.target ? { target: rec.target } : {};
                const scripts = cloneJson(ctx.regex.getScriptsByType(rec.typeCode, { allowedOnly: false, ...targetOpts }) || []);
                const target = findRegexScript(scripts, { script_id: rec.scriptId, script_name: rec.scriptName });
                if (!target) {
                    skipped++;
                    continue;
                }
                if (!force && Boolean(target.disabled) !== Boolean(rec.afterDisabled)) {
                    skipped++;
                    continue;
                }
                target.disabled = Boolean(rec.beforeDisabled);
                await ctx.regex.saveScriptsByType(scripts, rec.typeCode, targetOpts);
                registry?.notify?.();
                restored++;
                continue;
            }
            if (rec?.type === 'world') {
                if (typeof ctx.loadWorldInfo !== 'function' || typeof ctx.saveWorldInfo !== 'function') {
                    throw new Error(i18n('World book interface is unavailable'));
                }
                const data = await ctx.loadWorldInfo(rec.book);
                if (!data || !data.entries || typeof data.entries !== 'object') {
                    if (!force) {
                        skipped++;
                        continue;
                    }
                    throw new Error(i18nFormat('Could not read "${0}", so nothing was changed', rec.book));
                }
                const entryKey = findWorldEntryKey(data, rec.uid);
                if (!entryKey || !data.entries[entryKey]) {
                    skipped++;
                    continue;
                }
                const next = cloneJson(data);
                const entry = next.entries[entryKey];
                let changed = false;
                if (rec.disable) {
                    const cur = { exists: Object.hasOwn(entry, 'disable'), value: entry.disable };
                    if (force || sameSettingState(cur, rec.disable.after)) {
                        if (rec.disable.before.exists) entry.disable = rec.disable.before.value;
                        else delete entry.disable;
                        changed = true;
                    } else {
                        skipped++;
                    }
                }
                if (Array.isArray(rec.addedKeys) && rec.addedKeys.length && Array.isArray(entry.key)) {
                    const drop = new Set(rec.addedKeys.map(k => String(k).toLowerCase()));
                    const kept = entry.key.filter(k => !drop.has(String(k).toLowerCase()));
                    if (kept.length !== entry.key.length) {
                        entry.key = kept;
                        changed = true;
                    }
                }
                if (changed) {
                    await ctx.saveWorldInfo(rec.book, next, true, { refreshEditor: true });
                    registry?.notify?.();
                    restored++;
                }
                continue;
            }
            if (rec?.type === 'preset') {
                if (typeof ctx.presets?.save !== 'function') {
                    throw new Error(i18n('Failed to save the preset'));
                }
                const latestBody = readLatestPresetBody(ctx, rec.ref);
                if (!latestBody) {
                    if (!force) {
                        skipped++;
                        continue;
                    }
                    throw new Error(i18n('Failed to save the preset'));
                }
                const undoHit = findPresetOrderItem(latestBody, rec.identifier, rec.charId);
                if (!undoHit) {
                    skipped++;
                    continue;
                }
                if (!force && Boolean(undoHit.orderItem.enabled) !== Boolean(rec.afterEnabled)) {
                    skipped++;
                    continue;
                }
                undoHit.orderItem.enabled = Boolean(rec.beforeEnabled);
                // 不传 { select: true }：若用户已切至其他预设，仅静默还原原预设文件而不强切用户当前选中预设
                const undoSaved = await ctx.presets.save(rec.ref, cleanPresetForSave(ctx, latestBody));
                if (!undoSaved || undoSaved.ok === false) {
                    throw new Error(i18n('Failed to save the preset'));
                }
                registry?.notify?.();
                restored++;
            }
        } catch (err) {
            errors.push(err);
        }
    }

    if (touchedSettings) {
        syncModuleDomControls(ctx);
        persistAndNotify(ctx, registry, { emitOrchChanged: true });
    }
    if (errors.length > 0) {
        const firstMsg = String(errors[0]?.message || errors[0] || '');
        throw new Error(firstMsg || i18n('Rollback partially failed'));
    }
    return { restored, skipped };
}

/**
 * 执行用户确认勾选的「问问」修改动作。
 * 返回变更明细、可序列化的改动记录 `undoData`（存进持久化改动记录，刷新后仍可撤回）与便捷 `undo()`。
 */
export async function executeAskActions(actions, ctx, { registry = null } = {}) {
    if (!ctx || typeof ctx !== 'object') {
        throw new Error(i18n('Luker context is unavailable'));
    }
    const list = Array.isArray(actions) ? actions : [];
    if (!list.length) {
        throw new Error(i18n('No changes selected'));
    }

    const preflightBooks = await preflightValidateActions(list, ctx);

    const records = [];
    const appliedLines = [];
    let primaryWs = '';
    const undoData = { version: UNDO_DATA_VERSION, records };

    const runSettingsAction = (kind, paths, fn) => {
        const before = captureSettingPaths(ctx, paths);
        let ok = false;
        try {
            ok = fn();
        } finally {
            const after = captureSettingPaths(ctx, paths);
            const changes = diffSettingCaptures(before, after);
            if (changes.length) records.push({ type: 'settings', kind, changes });
        }
        if (!ok) throw new Error(i18n('Operation failed'));
    };

    try {
        for (const act of list) {
            const desc = describeAskAction(act, ctx);
            if (!primaryWs && desc.ws) primaryWs = desc.ws;

            if (act.kind === 'apply_bundle') {
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.apply_bundle, () => Boolean(applySimplePresetBundle(act.bundle_id, ctx, registry)));
                appliedLines.push(i18nFormat('${0} (${1})', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_memory_tier') {
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.set_memory_tier, () => applyMemoryQuickTier(act.tier, ctx, registry));
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_memory_tag_filter') {
                ctx.extensionSettings = ctx.extensionSettings || {};
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.set_memory_tag_filter, () => {
                    if (act.filter_mode) applyTagFilterMode(ctx.extensionSettings, act.filter_mode);
                    if (act.extra_tags) appendExtraTagsToFilter(ctx.extensionSettings, act.extra_tags, { preserveEnabled: act.filter_mode === 'off' });
                    persistAndNotify(ctx, registry);
                    return true;
                });
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_search_tier') {
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.set_search_tier, () => applySearchSimplePreset(act.tier, ctx, registry));
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_sd_tier') {
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.set_sd_tier, () => applySdQuickTier(act.tier, ctx, registry));
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_orch_tier') {
                runSettingsAction(act.kind, SETTING_PATHS_BY_KIND.set_orch_tier, () => applyOrchQuickTier(act.tier, ctx, registry));
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_chat_option') {
                ctx.chatCompletionSettings = ctx.chatCompletionSettings || {};
                const runtimeKey = resolveChatRuntimeKey(act.key);
                runSettingsAction(act.kind, [`chat:${runtimeKey}`], () => {
                    const next = typeof act.bool_value === 'boolean' ? act.bool_value : act.num_value;
                    if (next === undefined) return false;
                    ctx.chatCompletionSettings[runtimeKey] = next;
                    syncChatOptionDom(runtimeKey, next);
                    persistAndNotify(ctx, registry);
                    return true;
                });
                appliedLines.push(`${desc.title} ${desc.detail}`);
                continue;
            }

            if (act.kind === 'set_auxiliary_model') {
                const before = readAuxBindings(ctx);
                const payload = {};
                if (act.profile_name !== undefined) payload.profileName = act.profile_name;
                if (act.preset_name !== undefined) payload.presetName = act.preset_name;
                try {
                    await writeAuxBindings(ctx, payload, registry);
                } finally {
                    const after = readAuxBindings(ctx);
                    if (after.profileName !== before.profileName || after.presetName !== before.presetName) {
                        records.push({ type: 'aux', before, after });
                    }
                }
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'toggle_regex') {
                if (!ctx.regex?.getScriptsByType || !ctx.regex?.saveScriptsByType) {
                    throw new Error(i18n('Regex interface is unavailable'));
                }
                const typeCode = resolveRegexTypeCode(ctx, act.scope);
                const regexTarget = captureRegexTarget(ctx, act.scope);
                const targetOpts = regexTarget ? { target: regexTarget } : {};
                const rawScripts = ctx.regex.getScriptsByType(typeCode, { allowedOnly: false, ...targetOpts }) || [];
                const nextCopy = cloneJson(rawScripts);
                const target = findRegexScript(nextCopy, act);
                if (!target) {
                    throw new Error(i18nFormat('Regex script "${0}" not found', act.script_name || act.script_id));
                }
                const beforeDisabled = Boolean(target.disabled);
                target.disabled = !act.bool_value;
                await ctx.regex.saveScriptsByType(nextCopy, typeCode, targetOpts);
                registry?.notify?.();
                if (beforeDisabled !== Boolean(target.disabled)) {
                    records.push({
                        type: 'regex',
                        typeCode,
                        ...(regexTarget ? { target: regexTarget } : {}),
                        scriptId: String(target.id || ''),
                        scriptName: String(target.scriptName || ''),
                        beforeDisabled,
                        afterDisabled: Boolean(target.disabled),
                    });
                }
                appliedLines.push(`${desc.title}`);
                continue;
            }

            if (act.kind === 'toggle_world_entry') {
                if (typeof ctx.loadWorldInfo !== 'function' || typeof ctx.saveWorldInfo !== 'function') {
                    throw new Error(i18n('World book interface is unavailable'));
                }
                let data = null;
                if (preflightBooks.has(act.book)) {
                    data = preflightBooks.get(act.book);
                    preflightBooks.delete(act.book);
                } else {
                    data = await ctx.loadWorldInfo(act.book);
                }
                if (!data || !data.entries || typeof data.entries !== 'object') {
                    throw new Error(i18nFormat('Could not read "${0}", so nothing was changed', act.book));
                }
                const entryKey = findWorldEntryKey(data, act.uid);
                if (!entryKey || !data.entries[entryKey]) {
                    throw new Error(i18nFormat('Entry #${0} not found in "${1}"', act.uid, act.book));
                }
                const nextBook = cloneJson(data);
                const targetEntry = nextBook.entries[entryKey];
                const disableBefore = { exists: Object.hasOwn(targetEntry, 'disable'), value: cloneJson(targetEntry.disable) };
                const addedKeys = [];
                if (typeof act.bool_value === 'boolean') {
                    targetEntry.disable = !act.bool_value;
                }
                if (Array.isArray(act.add_keys) && act.add_keys.length) {
                    const existingKeys = Array.isArray(targetEntry.key) ? targetEntry.key.map(String) : [];
                    const seen = new Set(existingKeys.map(k => k.toLowerCase()));
                    for (const k of act.add_keys) {
                        if (!seen.has(k.toLowerCase())) {
                            seen.add(k.toLowerCase());
                            existingKeys.push(k);
                            addedKeys.push(k);
                        }
                    }
                    targetEntry.key = existingKeys;
                }
                const disableAfter = { exists: Object.hasOwn(targetEntry, 'disable'), value: cloneJson(targetEntry.disable) };
                await ctx.saveWorldInfo(act.book, nextBook, true, { refreshEditor: true });
                registry?.notify?.();
                const disableChanged = !sameSettingState(disableBefore, disableAfter);
                if (disableChanged || addedKeys.length) {
                    records.push({
                        type: 'world',
                        book: act.book,
                        uid: Number(act.uid),
                        ...(disableChanged ? { disable: { before: disableBefore, after: disableAfter } } : {}),
                        addedKeys,
                    });
                }
                appliedLines.push(i18nFormat('${0} (${1})', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'toggle_preset_entry') {
                const live = ctx.presets?.getLive?.('openai');
                const selectedRef = live?.ref || ctx.presets?.getSelected?.('openai');
                if (!live?.body || !selectedRef?.name || typeof ctx.presets?.save !== 'function') {
                    throw new Error(i18n('No chat completion preset selected'));
                }
                if (isAnyBuiltinPresetRefSyntax(selectedRef.name)) {
                    throw new Error(i18n('Built-in presets are read-only — save a copy first'));
                }
                const nextBody = cloneJson(live.body);
                const hit = findPresetOrderItem(nextBody, act.identifier);
                if (!hit) {
                    throw new Error(i18nFormat('Preset entry "${0}" not found', act.identifier));
                }
                const beforeEnabled = Boolean(hit.orderItem.enabled);
                hit.orderItem.enabled = Boolean(act.bool_value);
                const saved = await ctx.presets.save(selectedRef, cleanPresetForSave(ctx, nextBody), { select: true });
                if (!saved || saved.ok === false) {
                    throw new Error(i18n('Failed to save the preset'));
                }
                registry?.notify?.();
                if (beforeEnabled !== Boolean(act.bool_value)) {
                    records.push({
                        type: 'preset',
                        ref: cloneJson({
                            collection: selectedRef.collection || 'openai',
                            name: selectedRef.name,
                            ...(selectedRef.origin ? { origin: selectedRef.origin } : {}),
                        }),
                        identifier: hit.promptHit.identifier,
                        charId: hit.orderGroup?.character_id ?? null,
                        beforeEnabled,
                        afterEnabled: Boolean(act.bool_value),
                    });
                }
                appliedLines.push(`${desc.title}`);
            }
        }
    } catch (execErr) {
        if (records.length) {
            try {
                await undoAskActionData(undoData, ctx, { registry, force: true });
            } catch (rbErr) {
                console.warn('[workbench/ask-actions] partial rollback error after execution failure:', rbErr);
                const origMsg = String(execErr?.message || execErr || i18n('Operation failed'));
                const rbMsg = String(rbErr?.message || rbErr || '');
                throw new Error(`${origMsg} (${i18nFormat('Rollback also failed (${0}) — please restore from Backups', rbMsg)})`);
            }
        }
        throw execErr;
    }

    return {
        appliedLines,
        primaryWs: primaryWs || 'preset',
        undoKind: ASK_UNDO_KIND,
        undoData,
        undo: () => (records.length
            ? undoAskActionData(undoData, ctx, { registry })
            : Promise.resolve({ restored: 0, skipped: 0 })),
    };
}
