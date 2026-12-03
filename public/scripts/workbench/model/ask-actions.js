// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 「问问（Ask）」安全可改动作引擎（零跨插件导入）：
//   - 对话期间模型仅通过 `wb_propose_changes` 提交待确认修改提议，绝不在后台静默写盘；
//   - 前端展示清晰的修改前后摘要清单，用户勾选并点击「一键应用」后才真正写入；
//   - 执行前先跑前置只读预检，执行中途任意一步异常立即触发全链路原子回滚，应用后随时可一键无损撤回。

import { isAnyBuiltinPresetRefSyntax } from '../../lib/builtin-presets.js';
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
    matchMemoryQuickTier,
    matchOrchQuickTier,
    matchSdQuickTier,
    matchSearchSimplePreset,
    matchSimplePresetBundle,
    persistAndNotify,
    syncCheckboxEl,
} from '../simple-presets.js';
import { applyConfigPayload, captureConfigPayload } from './config-backups.js';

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
            const extra = cleanStr(raw.extra_tags, 200);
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
        } else if (kind === 'set_auxiliary_model' && (raw.profile_name !== undefined || raw.preset_name !== undefined)) {
            normalized = {
                kind,
                ...(raw.profile_name !== undefined ? { profile_name: cleanStr(raw.profile_name, 80) } : {}),
                ...(raw.preset_name !== undefined ? { preset_name: cleanStr(raw.preset_name, 80) } : {}),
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
        const curVal = ctx?.chatCompletionSettings?.[action.key];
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

function appendExtraTagsToFilter(ext, extraTagsRaw) {
    if (!ext.memory_lens || typeof ext.memory_lens !== 'object') ext.memory_lens = {};
    if (!ext.memory_lens.tagFilter || typeof ext.memory_lens.tagFilter !== 'object') {
        applyTagFilterMode(ext, 'think-only');
    }
    const tf = ext.memory_lens.tagFilter;
    tf.enabled = true;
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
    const incoming = String(extraTagsRaw || '')
        .split(/[,，\s]+/)
        .map(s => s.replace(/^<+|\/?>+$/g, '').trim())
        .filter(s => s && /^[a-zA-Z0-9_!:.-]+$/.test(s));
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
    const needleId = String(act.script_id || '').trim();
    const needleName = String(act.script_name || '').trim().toLowerCase();
    return (Array.isArray(scripts) ? scripts : []).find(s => (needleId && String(s?.id || '') === needleId)
        || (needleName && String(s?.scriptName || '').trim().toLowerCase() === needleName));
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
async function preflightValidateActions(list, ctx) {
    const worldBookCache = new Map();

    for (const act of list) {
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
            if (!act.filter_mode && !act.extra_tags) throw new Error(i18n('Operation failed'));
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
            const isNum = Object.hasOwn(VALID_CHAT_NUM_BOUNDS, act.key) && Number.isFinite(Number(act.num_value));
            if (!isBool && !isNum) {
                throw new Error(i18n('Operation failed'));
            }
            continue;
        }
        if (act.kind === 'set_auxiliary_model') {
            if (act.profile_name === undefined && act.preset_name === undefined) {
                throw new Error(i18n('Operation failed'));
            }
            continue;
        }
        if (act.kind === 'toggle_regex') {
            if (!ctx.regex?.getScriptsByType || !ctx.regex?.saveScriptsByType) {
                throw new Error(i18n('Regex interface is unavailable'));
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
                if (!data || typeof data.entries !== 'object') {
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

/**
 * 执行用户确认勾选的「问问」修改动作，返回变更明细与一键无损撤回函数。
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

    const configBefore = captureConfigPayload(ctx);
    let touchedConfig = false;
    const customUndos = [];
    const appliedLines = [];
    let primaryWs = '';

    const rollbackAll = async () => {
        const rollbackErrors = [];
        for (const fn of [...customUndos].reverse()) {
            try {
                await fn();
            } catch (err) {
                rollbackErrors.push(err);
            }
        }
        if (touchedConfig) {
            try {
                await applyConfigPayload(ctx, configBefore, { registry });
            } catch (err) {
                rollbackErrors.push(err);
            }
        }
        if (rollbackErrors.length > 0) {
            const firstMsg = String(rollbackErrors[0]?.message || rollbackErrors[0] || '');
            throw new Error(firstMsg || i18n('Rollback partially failed'));
        }
    };

    try {
        for (const act of list) {
            const desc = describeAskAction(act, ctx);
            if (!primaryWs && desc.ws) primaryWs = desc.ws;

            if (act.kind === 'apply_bundle') {
                const applied = applySimplePresetBundle(act.bundle_id, ctx, registry);
                if (!applied) throw new Error(i18n('Unknown preset'));
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0} (${1})', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_memory_tier') {
                if (!applyMemoryQuickTier(act.tier, ctx, registry)) {
                    throw new Error(i18n('Operation failed'));
                }
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_memory_tag_filter') {
                ctx.extensionSettings = ctx.extensionSettings || {};
                if (act.filter_mode) {
                    applyTagFilterMode(ctx.extensionSettings, act.filter_mode);
                }
                if (act.extra_tags) {
                    appendExtraTagsToFilter(ctx.extensionSettings, act.extra_tags);
                }
                persistAndNotify(ctx, registry);
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_search_tier') {
                if (!applySearchSimplePreset(act.tier, ctx, registry)) {
                    throw new Error(i18n('Operation failed'));
                }
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_sd_tier') {
                if (!applySdQuickTier(act.tier, ctx, registry)) {
                    throw new Error(i18n('Operation failed'));
                }
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_orch_tier') {
                if (!applyOrchQuickTier(act.tier, ctx, registry)) {
                    throw new Error(i18n('Operation failed'));
                }
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_chat_option') {
                ctx.chatCompletionSettings = ctx.chatCompletionSettings || {};
                const hadKey = Object.prototype.hasOwnProperty.call(ctx.chatCompletionSettings, act.key);
                const prevVal = ctx.chatCompletionSettings[act.key];
                const boolDomId = CHAT_BOOL_DOM_IDS[act.key];
                const prevDomChecked = boolDomId && typeof document !== 'undefined' && document.getElementById(boolDomId)
                    ? Boolean(document.getElementById(boolDomId).checked)
                    : Boolean(prevVal);
                const numDomIds = CHAT_NUM_DOM_IDS[act.key];
                const prevDomNum = numDomIds && typeof document !== 'undefined' && document.getElementById(numDomIds[0])
                    ? document.getElementById(numDomIds[0]).value
                    : undefined;

                if (typeof act.bool_value === 'boolean') {
                    ctx.chatCompletionSettings[act.key] = act.bool_value;
                    syncChatOptionDom(act.key, act.bool_value);
                    if (act.key === 'function_calling') {
                        touchedConfig = true;
                    }
                } else if (act.num_value !== undefined) {
                    ctx.chatCompletionSettings[act.key] = act.num_value;
                    syncChatOptionDom(act.key, act.num_value);
                }
                persistAndNotify(ctx, registry);

                customUndos.push(async () => {
                    if (ctx.chatCompletionSettings) {
                        if (!hadKey || prevVal === undefined) {
                            delete ctx.chatCompletionSettings[act.key];
                        } else {
                            ctx.chatCompletionSettings[act.key] = prevVal;
                        }
                    }
                    if (typeof act.bool_value === 'boolean') {
                        syncChatOptionDom(act.key, prevVal !== undefined ? Boolean(prevVal) : prevDomChecked);
                    } else if (prevVal !== undefined) {
                        syncChatOptionDom(act.key, prevVal);
                    } else if (prevDomNum !== undefined && numDomIds && typeof document !== 'undefined') {
                        for (const id of numDomIds) {
                            const el = document.getElementById(id);
                            if (el && 'value' in el) el.value = prevDomNum;
                        }
                    }
                    persistAndNotify(ctx, registry);
                });
                appliedLines.push(`${desc.title} ${desc.detail}`);
                continue;
            }

            if (act.kind === 'set_auxiliary_model') {
                const cmApi = ctx.getExtensionApi?.('connection-manager');
                const payload = {};
                if (act.profile_name !== undefined) payload.profileName = act.profile_name;
                if (act.preset_name !== undefined) payload.presetName = act.preset_name;
                if (typeof cmApi?.setAuxiliaryConfig === 'function') {
                    const auxRes = await cmApi.setAuxiliaryConfig(payload);
                    if (auxRes && auxRes.ok === false) {
                        throw new Error(auxRes.error || i18n('Operation failed'));
                    }
                } else {
                    ctx.extensionSettings = ctx.extensionSettings || {};
                    ctx.extensionSettings.connectionManager = ctx.extensionSettings.connectionManager || {};
                    if (act.profile_name !== undefined) ctx.extensionSettings.connectionManager.auxiliaryProfile = act.profile_name;
                    if (act.preset_name !== undefined) ctx.extensionSettings.connectionManager.auxiliaryPreset = act.preset_name;
                    persistAndNotify(ctx, registry);
                }
                touchedConfig = true;
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'toggle_regex') {
                if (!ctx.regex?.getScriptsByType || !ctx.regex?.saveScriptsByType) {
                    throw new Error(i18n('Regex interface is unavailable'));
                }
                const typeCode = resolveRegexTypeCode(ctx, act.scope);
                const rawScripts = ctx.regex.getScriptsByType(typeCode, { allowedOnly: false }) || [];
                const prevCopy = JSON.parse(JSON.stringify(rawScripts));
                const nextCopy = JSON.parse(JSON.stringify(rawScripts));
                const target = findRegexScript(nextCopy, act);
                if (!target) {
                    throw new Error(i18nFormat('Regex script "${0}" not found', act.script_name || act.script_id));
                }
                target.disabled = !act.bool_value;
                await ctx.regex.saveScriptsByType(nextCopy, typeCode);
                registry?.notify?.();
                customUndos.push(async () => {
                    await ctx.regex.saveScriptsByType(prevCopy, typeCode);
                    registry?.notify?.();
                });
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
                if (!data || typeof data.entries !== 'object') {
                    throw new Error(i18nFormat('Could not read "${0}", so nothing was changed', act.book));
                }
                const entryKey = Object.keys(data.entries).find(k => Number(data.entries[k]?.uid) === Number(act.uid))
                    ?? (data.entries[act.uid] ? String(act.uid) : '');
                if (!entryKey || !data.entries[entryKey]) {
                    throw new Error(i18nFormat('Entry #${0} not found in "${1}"', act.uid, act.book));
                }
                const prevBook = JSON.parse(JSON.stringify(data));
                const nextBook = JSON.parse(JSON.stringify(data));
                const targetEntry = nextBook.entries[entryKey];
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
                        }
                    }
                    targetEntry.key = existingKeys;
                }
                await ctx.saveWorldInfo(act.book, nextBook, true, { refreshEditor: true });
                registry?.notify?.();
                customUndos.push(async () => {
                    await ctx.saveWorldInfo(act.book, prevBook, true, { refreshEditor: true });
                    registry?.notify?.();
                });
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
                const nextBody = JSON.parse(JSON.stringify(live.body));
                const hit = findPresetOrderItem(nextBody, act.identifier);
                if (!hit) {
                    throw new Error(i18nFormat('Preset entry "${0}" not found', act.identifier));
                }
                const targetIdentifier = hit.promptHit.identifier;
                const targetCharId = hit.orderGroup?.character_id ?? null;
                const prevEnabled = Boolean(hit.orderItem.enabled);

                hit.orderItem.enabled = Boolean(act.bool_value);
                const cleanBody = cleanPresetForSave(ctx, nextBody);
                const saved = await ctx.presets.save(selectedRef, cleanBody, { select: true });
                if (!saved || saved.ok === false) {
                    throw new Error(i18n('Failed to save the preset'));
                }
                registry?.notify?.();

                customUndos.push(async () => {
                    const curLive = ctx.presets?.getLive?.('openai');
                    const curRef = curLive?.ref || ctx.presets?.getSelected?.('openai');
                    let latestBody = null;
                    if (curLive?.body && samePresetIdentity(curRef, selectedRef)) {
                        latestBody = JSON.parse(JSON.stringify(curLive.body));
                    } else if (typeof ctx.presets?.getStored === 'function') {
                        const storedSnap = ctx.presets.getStored(selectedRef);
                        if (storedSnap?.body) {
                            latestBody = JSON.parse(JSON.stringify(storedSnap.body));
                        }
                    }
                    if (!latestBody) {
                        throw new Error(i18n('Failed to save the preset'));
                    }
                    const undoHit = findPresetOrderItem(latestBody, targetIdentifier, targetCharId);
                    if (!undoHit) {
                        throw new Error(i18nFormat('Preset entry "${0}" not found', targetIdentifier));
                    }
                    undoHit.orderItem.enabled = prevEnabled;
                    const cleanUndoBody = cleanPresetForSave(ctx, latestBody);
                    // 不传 { select: true }：若用户已切至其他预设，仅静默还原原预设文件而不强切用户当前选中预设
                    const undoSaved = await ctx.presets.save(selectedRef, cleanUndoBody);
                    if (!undoSaved || undoSaved.ok === false) {
                        throw new Error(i18n('Failed to save the preset'));
                    }
                    registry?.notify?.();
                });
                appliedLines.push(`${desc.title}`);
            }
        }
    } catch (execErr) {
        try {
            await rollbackAll();
        } catch (rbErr) {
            console.warn('[workbench/ask-actions] partial rollback error after execution failure:', rbErr);
        }
        throw execErr;
    }

    return {
        appliedLines,
        primaryWs: primaryWs || 'preset',
        undo: rollbackAll,
    };
}
