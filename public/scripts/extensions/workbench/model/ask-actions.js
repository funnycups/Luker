// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 「问问（Ask）」安全可改动作引擎：
//   - 对话期间模型仅通过 `wb_propose_changes` 提交待确认修改提议，绝不在后台静默写盘；
//   - 前端展示清晰的修改前后摘要清单，用户勾选并点击「一键应用」后才真正写入；
//   - 执行前先跑前置只读预检，执行中途任意一步异常立即触发全链路原子回滚，应用后随时可一键无损撤回。
//   - 功能档位、附加选项与功能动作全部来自各扩展 registerSettings 声明的 quickTiers，本文件不知道任何扩展的内部设置键。

import { isAnyBuiltinPresetRefSyntax, isBuiltinPresetRef } from '../../../lib/builtin-presets.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../../lib/openai-preset-fields.js';
import { resolveText } from '../../../lens-shared/settings-schema/core.js';
import { i18n, i18nFormat } from '../i18n.js';
import {
    SIMPLE_PRESET_BUNDLES,
    applySimplePresetBundle,
    checkSimpleSetupHealth,
    describeCustomCombo,
    matchSimplePresetBundle,
    nearestSimplePresetBundle,
    persistAndNotify,
} from '../simple-presets.js';
import {
    applyModule,
    tierRequirements,
    captureModules,
    describeModules,
    detectQuickTierOf,
    diffCaptures,
    getModule,
    listQuickModules,
    revertChanges,
    sameCaptureState,
} from './modules.js';
import { defaultRegistry } from '../registry.js';

const VALID_BUNDLE_IDS = new Set(SIMPLE_PRESET_BUNDLES.map(b => b.id));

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
    'set_feature_tier',
    'set_feature_option',
    'run_feature_action',
    'set_chat_option',
    'set_auxiliary_model',
    'toggle_regex',
    'toggle_world_entry',
    'toggle_preset_entry',
]);

/** 已注册且带快捷档位的功能（来自各扩展声明），供工具定义与校验共用。 */
function askFeatures(registry = null) {
    return listQuickModules(registry).map((def) => {
        const quick = def.quickTiers;
        return {
            id: def.id,
            def,
            tiers: quick.tiers.filter(t => !t.hidden).map(t => t.id),
            facets: (quick.facets || []).map(f => ({ id: f.id, options: f.options.filter(o => !o.hidden).map(o => o.id) })),
            actions: (quick.actions || []).map(act => act.id),
        };
    });
}

function featureCatalogText(registry = null) {
    return askFeatures(registry).map((f) => {
        const parts = [`${f.id} (${resolveText(f.def.quickTiers.label || f.def.title)}): tiers ${f.tiers.join('/')}`];
        for (const facet of f.facets) parts.push(`option ${facet.id} = ${facet.options.join('/')}`);
        if (f.actions.length) parts.push(`actions ${f.actions.join('/')}`);
        return parts.join('; ');
    }).join(' | ');
}

/** 供 `askTools` 注册的结构化修改提议工具定义（功能与档位取自已注册的扩展声明）。 */
export function buildAskProposeToolDef(registry = null) {
    const features = askFeatures(registry);
    const tierEnum = [...new Set(features.flatMap(f => f.tiers))];
    const facetEnum = [...new Set(features.flatMap(f => f.facets.map(x => x.id)))];
    const optionEnum = [...new Set(features.flatMap(f => f.facets.flatMap(x => x.options)))];
    const actionEnum = [...new Set(features.flatMap(f => f.actions))];
    const catalog = featureCatalogText(registry) || 'none installed';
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
                                    description: `Action type: apply_bundle (out-of-the-box setup bundle), set_feature_tier (switch one feature to a plain-language tier), set_feature_option (set an extra option of a feature), run_feature_action (run a feature action with a text value), set_chat_option (function_calling/stream_openai/show_thoughts/temperature/openai_max_tokens/openai_max_context), set_auxiliary_model (background helper profile/preset), toggle_regex (enable/disable a global/character/preset regex script), toggle_world_entry (enable/disable a lorebook entry or append trigger keys), toggle_preset_entry (enable/disable a prompt entry in active editable preset). Features: ${catalog}.`,
                                },
                                bundle_id: {
                                    type: 'string',
                                    enum: [...VALID_BUNDLE_IDS],
                                    description: 'Required ONLY when kind is apply_bundle. Omit otherwise.',
                                },
                                feature: {
                                    type: 'string',
                                    ...(features.length ? { enum: features.map(f => f.id) } : {}),
                                    description: 'Required for set_feature_tier, set_feature_option and run_feature_action. Omit otherwise.',
                                },
                                tier: {
                                    type: 'string',
                                    ...(tierEnum.length ? { enum: tierEnum } : {}),
                                    description: 'Required ONLY for set_feature_tier; must be one of the tiers of the chosen feature. Omit otherwise.',
                                },
                                option: {
                                    type: 'string',
                                    ...(facetEnum.length ? { enum: facetEnum } : {}),
                                    description: 'Required ONLY for set_feature_option: the option name. Omit otherwise.',
                                },
                                option_value: {
                                    type: 'string',
                                    ...(optionEnum.length ? { enum: optionEnum } : {}),
                                    description: 'Required ONLY for set_feature_option: the option value. Omit otherwise.',
                                },
                                action: {
                                    type: 'string',
                                    ...(actionEnum.length ? { enum: actionEnum } : {}),
                                    description: 'Required ONLY for run_feature_action. Omit otherwise.',
                                },
                                value: {
                                    type: 'string',
                                    description: 'For run_feature_action: the text the action needs (e.g. comma-separated tags). Omit otherwise.',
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

function normalizeFeatureAction(kind, raw, registry = null) {
    const featureId = cleanStr(raw.feature, 64);
    const feature = askFeatures(registry).find(f => f.id === featureId);
    if (!feature) return null;
    if (kind === 'set_feature_tier') {
        const tier = cleanStr(raw.tier, 64);
        return feature.tiers.includes(tier) ? { kind, feature: featureId, tier } : null;
    }
    if (kind === 'set_feature_option') {
        const option = cleanStr(raw.option, 64);
        const value = cleanStr(raw.option_value, 64);
        const facet = feature.facets.find(f => f.id === option);
        return facet && facet.options.includes(value) ? { kind, feature: featureId, option, option_value: value } : null;
    }
    const actionId = cleanStr(raw.action, 64);
    const action = feature.def.quickTiers.actions?.find(act => act.id === actionId);
    if (!action) return null;
    const value = cleanStr(raw.value, 400);
    if (typeof action.validate === 'function' && !action.validate(value)) return null;
    return { kind, feature: featureId, action: actionId, value };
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
        } else if (kind === 'set_feature_tier' || kind === 'set_feature_option' || kind === 'run_feature_action') {
            normalized = normalizeFeatureAction(kind, raw);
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
export function simpleStateSummary(ctx, registry = null) {
    if (!ctx?.extensionSettings) return null;
    const near = nearestSimplePresetBundle(ctx, registry);
    const bundle = near ? SIMPLE_PRESET_BUNDLES.find(b => b.id === near.id) : null;
    const bundleText = !bundle
        ? i18n('Custom setup')
        : (near.exact ? bundle.title() : `${i18n('Custom setup')}（${describeCustomCombo(ctx, registry)}）`);
    const out = { 开箱方案: bundleText };
    const status = describeModules(registry);
    for (const def of listQuickModules(registry)) {
        const info = status[def.id];
        out[info.title] = currentTierText(def, info);
        for (const facet of def.quickTiers.facets || []) {
            const cur = detectQuickTierOf(def, facet.id);
            const opt = facet.options.find(o => o.id === cur);
            if (facet.label) out[`${info.title} · ${resolveText(facet.label)}`] = opt ? resolveText(opt.label || opt.id) : (cur || '—');
        }
    }
    out.函数调用 = ctx.chatCompletionSettings?.function_calling ? i18n('On') : i18n('Off');
    return out;
}

function tierLabel(def, tierId) {
    const tier = def?.quickTiers?.tiers?.find(t => t.id === tierId);
    if (!tier) return tierId ? tierId : i18n('Custom setup');
    return resolveText(tier.status || tier.label);
}

/**
 * A feature's current state in words: the declaration's own `describe()` when it has one, else the
 * tier label. The Ask overview and the proposal card's "before" value both use it, so the AI and
 * the card never name the current state differently.
 */
function currentTierText(def, info = null) {
    const status = info || describeModules()[def?.id];
    return status?.statusText || tierLabel(def, status?.tierId ?? (def ? detectQuickTierOf(def) : ''));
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
    if (kind === 'set_feature_tier' || kind === 'set_feature_option' || kind === 'run_feature_action') {
        const def = getModule(action.feature);
        const title = resolveText(def?.quickTiers?.label || def?.title) || action.feature;
        const ws = def?.tone || 'other';
        if (kind === 'set_feature_tier') {
            return {
                title: i18nFormat('Change ${0} mode', title),
                detail: `${def ? currentTierText(def) : tierLabel(def, '')} → ${tierLabel(def, action.tier)}`,
                ws,
            };
        }
        if (kind === 'set_feature_option') {
            const facet = def?.quickTiers?.facets?.find(f => f.id === action.option);
            const opt = facet?.options?.find(o => o.id === action.option_value);
            return {
                title: i18nFormat('Change ${0} option', title),
                detail: `${resolveText(facet?.label) || action.option} → ${resolveText(opt?.label) || action.option_value}`,
                ws,
            };
        }
        const act = def?.quickTiers?.actions?.find(x => x.id === action.action);
        const detail = typeof act?.describe === 'function' ? resolveText(() => act.describe(action.value)) : action.value;
        return {
            title: `${title} · ${resolveText(act?.label) || action.action}`,
            detail,
            ws,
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

function readChatOption(ctx, runtimeKey) {
    const cfg = ctx?.chatCompletionSettings;
    if (!cfg || typeof cfg !== 'object' || !Object.hasOwn(cfg, runtimeKey) || cfg[runtimeKey] === undefined) return { exists: false };
    return { exists: true, value: cloneJson(cfg[runtimeKey]) };
}

function writeChatOption(ctx, runtimeKey, state) {
    ctx.chatCompletionSettings = ctx.chatCompletionSettings || {};
    if (state?.exists) ctx.chatCompletionSettings[runtimeKey] = cloneJson(state.value);
    else delete ctx.chatCompletionSettings[runtimeKey];
    const value = state?.exists ? state.value : undefined;
    syncChatOptionDom(runtimeKey, Object.hasOwn(CHAT_BOOL_DOM_IDS, runtimeKey) ? Boolean(value) : value);
}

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

/** 方案或档位依赖的功能不可用（被禁用 / 需要更新）时拒绝套用，避免只生效一半。 */
function assertSetupHealthy(act, ctx) {
    if (act.kind === 'apply_bundle') {
        const res = checkSimpleSetupHealth(ctx).bundles[act.bundle_id];
        if (res && !res.ok) {
            throw new Error(res.disabled
                ? i18n('One of the extensions required by this setup is currently disabled')
                : i18nFormat('This setup needs an update before it can be applied (missing: ${0})', res.missing.join(', ')));
        }
        return;
    }
    if (act.kind !== 'set_feature_tier') return;
    const req = tierRequirements(act.feature, act.tier, ctx);
    if (!req.ok) {
        throw new Error(req.disabled
            ? i18n('One of the extensions required by this setup is currently disabled')
            : i18nFormat('This setup needs an update before it can be applied (missing: ${0})', req.missing.join(', ')));
    }
}

/**
 * 前置只读预检：在真正写入任何配置、正则、世界书或预设前校验所有目标均存在且可写，
 * 一旦发现非法项或只读内置预设，立即抛错零污染退出。
 */
async function preflightValidateActions(list, ctx) {
    const worldBookCache = new Map();

    for (const act of list) {
        if (act && typeof act === 'object') assertSetupHealthy(act, ctx);
        if (!act || typeof act !== 'object') {
            throw new Error(i18n('Operation failed'));
        }
        if (act.kind === 'apply_bundle') {
            if (!VALID_BUNDLE_IDS.has(act.bundle_id)) throw new Error(i18n('Unknown preset'));
            continue;
        }
        if (act.kind === 'set_feature_tier' || act.kind === 'set_feature_option' || act.kind === 'run_feature_action') {
            if (!normalizeFeatureAction(act.kind, act)) throw new Error(i18n('Operation failed'));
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
                const profiles = typeof ctx.connectionProfiles?.list === 'function' ? ctx.connectionProfiles.list() : null;
                if (Array.isArray(profiles)) {
                    const hit = profiles.find(p => String(p?.name || '').trim() === act.profile_name);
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

/** 每类配置型动作执行前后需要对比的功能（null = 全部功能）。 */
function modulesTouchedBy(act) {
    if (act.kind === 'apply_bundle') return null;
    const def = getModule(act.feature);
    if (act.kind === 'set_feature_tier') {
        const tier = def?.quickTiers?.tiers?.find(t => t.id === act.tier);
        return [act.feature, ...(tier?.requires || []), 'core'];
    }
    return [act.feature];
}

export const ASK_UNDO_KIND = 'ask-actions';
const UNDO_DATA_VERSION = 2;

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function connectionManagerApi(ctx) {
    const api = ctx?.getExtensionApi?.('connection-manager');
    return api && typeof api === 'object' ? api : null;
}

function readAuxBindings(ctx) {
    const state = connectionManagerApi(ctx)?.getState?.() || {};
    return {
        profileName: String(state.auxiliaryProfile || ''),
        presetName: String(state.auxiliaryPreset || ''),
    };
}

async function writeAuxBindings(ctx, payload, registry) {
    const cmApi = connectionManagerApi(ctx);
    if (typeof cmApi?.setAuxiliaryConfig !== 'function') {
        throw new Error(i18n('Connection Manager is not available yet'));
    }
    const res = await cmApi.setAuxiliaryConfig(payload);
    if (res && res.ok === false) {
        throw new Error(res.error || i18n('Operation failed'));
    }
    (registry || defaultRegistry).notify?.();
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
                const res = await revertChanges(ctx, rec.changes, { force, registry });
                restored += res.restored;
                skipped += res.skipped.length;
                if (res.restored > 0) touchedSettings = true;
                continue;
            }
            if (rec?.type === 'chat') {
                const cur = readChatOption(ctx, rec.key);
                if (!force && !sameCaptureState(cur, rec.after)) {
                    skipped++;
                    continue;
                }
                writeChatOption(ctx, rec.key, rec.before);
                touchedSettings = true;
                restored++;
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
                    if (force || sameCaptureState(cur, rec.disable.after)) {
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
        persistAndNotify(ctx, registry);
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

    const runSettingsAction = async (kind, modules, fn) => {
        const before = captureModules(ctx, { modules, registry });
        let ok = false;
        try {
            ok = await fn();
        } finally {
            const after = captureModules(ctx, { modules, registry });
            const changes = diffCaptures(before, after);
            if (changes.length) records.push({ type: 'settings', kind, changes });
        }
        if (!ok) throw new Error(i18n('Operation failed'));
    };

    try {
        for (const act of list) {
            const desc = describeAskAction(act, ctx);
            if (!primaryWs && desc.ws) primaryWs = desc.ws;

            if (act.kind === 'apply_bundle') {
                await runSettingsAction(act.kind, modulesTouchedBy(act), async () => Boolean(await applySimplePresetBundle(act.bundle_id, ctx, registry)));
                appliedLines.push(i18nFormat('${0} (${1})', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_feature_tier' || act.kind === 'set_feature_option' || act.kind === 'run_feature_action') {
                await runSettingsAction(act.kind, modulesTouchedBy(act), async () => {
                    let ok;
                    if (act.kind === 'set_feature_tier') {
                        ok = await applyModule(act.feature, { tier: act.tier, ctx }, registry);
                    } else if (act.kind === 'set_feature_option') {
                        ok = await applyModule(act.feature, { facets: { [act.option]: act.option_value }, ctx }, registry);
                    } else {
                        const def = getModule(act.feature, registry);
                        const featureAction = def?.quickTiers?.actions?.find(x => x.id === act.action);
                        if (!featureAction) return false;
                        await featureAction.run(def.store, act.value);
                        ok = true;
                    }
                    if (ok) persistAndNotify(ctx, registry);
                    return ok;
                });
                appliedLines.push(i18nFormat('${0}: ${1}', desc.title, desc.detail));
                continue;
            }

            if (act.kind === 'set_chat_option') {
                ctx.chatCompletionSettings = ctx.chatCompletionSettings || {};
                const runtimeKey = resolveChatRuntimeKey(act.key);
                const next = typeof act.bool_value === 'boolean' ? act.bool_value : act.num_value;
                if (next === undefined) throw new Error(i18n('Operation failed'));
                const before = readChatOption(ctx, runtimeKey);
                writeChatOption(ctx, runtimeKey, { exists: true, value: next });
                const after = readChatOption(ctx, runtimeKey);
                if (!sameCaptureState(before, after)) records.push({ type: 'chat', key: runtimeKey, before, after });
                persistAndNotify(ctx, registry);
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
                const disableChanged = !sameCaptureState(disableBefore, disableAfter);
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
