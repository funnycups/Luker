// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Domain-split Ask proposal tools, strict live-state validation (zero silent
// clamping or dropping), canonical deduplication keys, and approval previews.

import { i18n, i18nFormat, listSeparator } from '../i18n.js';
import {
    describeQuickTiers,
    detectFacet,
    detectQuickTier,
    offTierOf,
    resolveText,
} from '../../../lens-shared/settings-schema/core.js';
import {
    CURRENT_PRESET_SENTINEL,
    getBuiltinPresetMeta,
    isBuiltinPresetRef,
    listBuiltinPresetMetas,
} from '../../../lib/builtin-presets.js';
import { getPresetRegexAllowKey } from '../../../lib/preset-ref-codec.js';
import { defaultRegistry } from '../registry.js';
import { SIMPLE_PRESET_BUNDLES } from '../simple-presets.js';
import {
    checkModules,
    getModule,
    listAiSlots,
    listQuickModules,
    moduleAvailability,
    tierRequirements,
} from './modules.js';

export const ASK_PROPOSAL_TOOL_NAMES = Object.freeze([
    'wb_propose_bundle',
    'wb_propose_feature_setting',
    'wb_propose_chat_setting',
    'wb_propose_model_assignment',
    'wb_propose_toggle_item',
]);

export const CHAT_SETTING_SPECS = Object.freeze({
    function_calling: Object.freeze({ runtimeKey: 'function_calling', valueType: 'boolean', labelKey: 'Function calling' }),
    stream_openai: Object.freeze({ runtimeKey: 'stream_openai', valueType: 'boolean', labelKey: 'Stream' }),
    show_thoughts: Object.freeze({ runtimeKey: 'show_thoughts', valueType: 'boolean', labelKey: 'Request Model Reasoning' }),
    temperature: Object.freeze({ runtimeKey: 'temp_openai', valueType: 'number', min: 0, labelKey: 'Temperature' }),
    openai_max_tokens: Object.freeze({ runtimeKey: 'openai_max_tokens', valueType: 'number', min: 1, labelKey: 'Max Tokens' }),
    openai_max_context: Object.freeze({ runtimeKey: 'openai_max_context', valueType: 'number', min: 1, labelKey: 'Context Size' }),
});

const REGEX_SCOPES = Object.freeze(['global', 'character', 'preset']);
const TOGGLE_DOMAINS = Object.freeze(['regex', 'world_entry', 'preset_entry']);

const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
export const resolveCtx = (ctx = null) => ctx || defaultGetContext();
export const resolveRegistry = (registry = null) => registry || defaultRegistry;
export const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const cloneJson = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

let proposalSeq = 0;
function nextProposalId() {
    proposalSeq += 1;
    return `prop_${Date.now().toString(36)}_${proposalSeq.toString(36)}`;
}

function makeToolDef(name, description, properties, required) {
    return {
        type: 'function',
        function: {
            name,
            description,
            parameters: {
                type: 'object',
                properties,
                required,
                additionalProperties: false,
            },
        },
    };
}

function fail(code, error, validOptions = undefined) {
    return validOptions !== undefined
        ? { ok: false, code, error, valid_options: validOptions }
        : { ok: false, code, error };
}

export function listOpenAiPresetNames(ctx) {
    const refs = ctx?.presets?.list?.('openai');
    if (Array.isArray(refs) && refs.length) {
        return [...new Set(
            refs
                .filter(r => !r || typeof r !== 'object' || r.origin?.kind !== 'character')
                .map(r => String(r?.name || r || '').trim())
                .filter(Boolean),
        )];
    }
    const names = ctx?.getPresetManager?.('openai')?.getAllPresets?.();
    return Array.isArray(names) ? [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))] : [];
}

function listBuiltinPresetRefs(ctx) {
    const fromCtx = ctx?.presets?.builtins?.list?.();
    if (Array.isArray(fromCtx) && fromCtx.length > 0) {
        return fromCtx.map(item => String(item?.ref || item || '').trim()).filter(Boolean);
    }
    return listBuiltinPresetMetas().map(m => m.ref);
}

function isValidBuiltinPreset(ctx, value) {
    if (isBuiltinPresetRef(value)) return true;
    const fromCtx = ctx?.presets?.builtins?.list?.();
    return Array.isArray(fromCtx) && fromCtx.some(item => String(item?.ref || item || '').trim() === value);
}

export function getConnectionManagerState(ctx) {
    const api = ctx?.getExtensionApi?.('connection-manager');
    if (typeof api?.getState !== 'function') return null;
    try {
        const raw = api.getState();
        if (!isPlainObject(raw)) return null;
        return {
            selectedProfileId: String(raw.selectedProfileId || ''),
            auxiliaryProfile: String(raw.auxiliaryProfile || ''),
            auxiliaryPreset: String(raw.auxiliaryPreset || ''),
            profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
            embedProfiles: Array.isArray(raw.embedProfiles) ? raw.embedProfiles : [],
            rerankProfiles: Array.isArray(raw.rerankProfiles) ? raw.rerankProfiles : [],
        };
    } catch {
        return null;
    }
}

export function readWorkbenchAiDefault(ctx) {
    const ext = ctx?.extensionSettings || {};
    const raw = isPlainObject(ext.workbench)
        ? ext.workbench
        : (isPlainObject(ext.luker_workbench) ? ext.luker_workbench : {});
    const def = isPlainObject(raw?.ai?.default) ? raw.ai.default : {};
    return {
        connection: String(def.connection || '').trim(),
        preset: String(def.preset || '').trim(),
    };
}

function readTemperatureBounds() {
    if (typeof document === 'undefined') {
        return { min: 0, max: Infinity, hasMax: false };
    }
    const el = document.getElementById('temp_openai');
    if (!el) return { min: 0, max: Infinity, hasMax: false };
    const rawMin = el.getAttribute?.('min');
    const rawMax = el.getAttribute?.('max');
    const hasMin = rawMin !== null && rawMin !== '' && Number.isFinite(Number(rawMin));
    const hasMax = rawMax !== null && rawMax !== '' && Number.isFinite(Number(rawMax));
    const min = hasMin ? Math.max(0, Number(rawMin)) : 0;
    const max = hasMax ? Number(rawMax) : Infinity;
    return { min, max, hasMax };
}

export function getActiveCharacterTarget(ctx) {
    if (!ctx || ctx.groupId) return null;
    const idx = ctx.characterId;
    if (idx === null || idx === undefined || idx === '' || Number(idx) < 0) return null;
    const character = ctx.characters?.[idx];
    if (!character || typeof character !== 'object') return null;
    return {
        characterId: idx,
        character,
        avatar: String(character.avatar || '').trim(),
    };
}

export function samePresetRef(a, b) {
    if (!a || !b) return false;
    if (String(a.collection || '') !== String(b.collection || '')) return false;
    if (String(a.name || '') !== String(b.name || '')) return false;
    const originOf = (ref) => (ref.origin?.kind === 'character' ? `character:${ref.origin.avatar || ''}` : 'global');
    return originOf(a) === originOf(b);
}

function resolvePresetRegexScopeResult(ctx, targetRef, body, live) {
    if (!targetRef?.name || !isPlainObject(body) || body._summary === true) {
        return { exists: false, scripts: [], allowed: false, missingReason: 'no_preset' };
    }
    const types = ctx?.regex?.SCRIPT_TYPES || { PRESET: 2 };
    const isLiveTarget = Boolean(live?.ref && samePresetRef(live.ref, targetRef));
    const direct = body?.extensions?.regex_scripts;
    let scripts;
    if (Array.isArray(direct)) {
        scripts = direct;
    } else if (targetRef.origin?.kind !== 'character') {
        const fromReadExt = ctx?.presets?.readExtensions?.(targetRef, 'regex_scripts');
        if (Array.isArray(fromReadExt)) {
            scripts = fromReadExt;
        } else if (isLiveTarget && typeof ctx?.regex?.getScriptsByType === 'function') {
            scripts = ctx.regex.getScriptsByType(types.PRESET, { allowedOnly: false, clone: true }) || [];
        } else {
            scripts = [];
        }
    } else if (isLiveTarget && typeof ctx?.regex?.getScriptsByType === 'function') {
        scripts = ctx.regex.getScriptsByType(types.PRESET, { allowedOnly: false, clone: true }) || [];
    } else {
        scripts = [];
    }

    const apiId = String(targetRef.collection || 'openai');
    const presetName = String(targetRef.name || '');
    const allowKey = getPresetRegexAllowKey(presetName, targetRef.origin);
    let allowed = false;
    if (ctx?.extensionSettings && Object.hasOwn(ctx.extensionSettings, 'preset_allowed_regex')) {
        const allowList = ctx.extensionSettings.preset_allowed_regex?.[apiId];
        allowed = Boolean(allowKey && Array.isArray(allowList) && allowList.includes(allowKey));
    } else if (isLiveTarget && typeof ctx?.regex?.getScriptsByType === 'function') {
        const allowedList = ctx.regex.getScriptsByType(types.PRESET, { allowedOnly: true, clone: true }) || [];
        allowed = allowedList.length > 0 && scripts.length > 0;
    }
    return { exists: true, scripts, allowed, presetRef: cloneJson(targetRef) };
}

/**
 * Loads a hydrated OpenAI preset body by ref, hydrating lazy `_summary: true`
 * global stubs via `ctx.ensurePresetHydrated` when needed.
 */
export async function loadHydratedPresetBody(ctx, targetRef) {
    if (!targetRef?.name) return null;
    const live = ctx?.presets?.getLive?.('openai');
    if (live?.ref?.name && isPlainObject(live.body) && live.body._summary !== true && samePresetRef(live.ref, targetRef)) {
        return cloneJson(live.body);
    }
    const getStored = typeof ctx?.presets?.getStored === 'function' ? ctx.presets.getStored : null;
    let stored = getStored ? getStored(targetRef) : null;
    if ((!stored?.body || stored.body._summary === true)
        && targetRef.origin?.kind !== 'character'
        && typeof ctx?.ensurePresetHydrated === 'function') {
        const hydrated = await ctx.ensurePresetHydrated(targetRef.collection || 'openai', targetRef.name);
        if (getStored) {
            stored = getStored(targetRef);
        }
        if ((!stored?.body || stored.body._summary === true) && isPlainObject(hydrated) && hydrated._summary !== true) {
            return cloneJson(hydrated);
        }
    }
    if (isPlainObject(stored?.body) && stored.body._summary !== true) {
        return cloneJson(stored.body);
    }
    return null;
}

export async function readRegexScopeScriptsAsync(ctx, scope, { avatar = '', presetRef = null } = {}) {
    if (scope !== 'preset') {
        return readRegexScopeScripts(ctx, scope, { avatar, presetRef });
    }
    const requestedRef = presetRef && presetRef.name ? presetRef : null;
    const live = ctx?.presets?.getLive?.('openai');
    const targetRef = requestedRef ? cloneJson(requestedRef) : cloneJson(live?.ref);
    if (!targetRef?.name) {
        return { exists: false, scripts: [], allowed: false, missingReason: 'no_preset' };
    }
    const body = await loadHydratedPresetBody(ctx, targetRef);
    return resolvePresetRegexScopeResult(ctx, targetRef, body, live);
}

export function readRegexScopeScripts(ctx, scope, { avatar = '', presetRef = null } = {}) {
    const types = ctx?.regex?.SCRIPT_TYPES || { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
    if (scope === 'global') {
        const direct = ctx?.extensionSettings?.regex;
        if (Array.isArray(direct)) {
            return { exists: true, scripts: direct, allowed: true };
        }
        if (typeof ctx?.regex?.getScriptsByType === 'function') {
            return { exists: true, scripts: ctx.regex.getScriptsByType(types.GLOBAL, { allowedOnly: false, clone: true }) || [], allowed: true };
        }
        return { exists: false, scripts: [], allowed: true };
    }

    if (scope === 'character') {
        const requestedAvatar = String(avatar || '').trim();
        const activeTarget = getActiveCharacterTarget(ctx);
        const target = requestedAvatar
            ? (() => {
                const idx = Array.isArray(ctx?.characters)
                    ? ctx.characters.findIndex(c => c && String(c.avatar || '').trim() === requestedAvatar)
                    : -1;
                if (idx < 0 || !ctx?.characters?.[idx]) return null;
                return { characterId: idx, character: ctx.characters[idx], avatar: requestedAvatar };
            })()
            : activeTarget;
        if (!target) {
            return { exists: false, scripts: [], allowed: false, missingReason: 'no_character' };
        }
        const isActiveTarget = Boolean(activeTarget && activeTarget.avatar === target.avatar);
        const direct = target.character?.data?.extensions?.regex_scripts;
        const scripts = Array.isArray(direct)
            ? direct
            : (isActiveTarget && typeof ctx?.regex?.getScriptsByType === 'function'
                ? (ctx.regex.getScriptsByType(types.SCOPED, { allowedOnly: false, clone: true }) || [])
                : []);
        let allowed = false;
        if (ctx?.extensionSettings && Object.hasOwn(ctx.extensionSettings, 'character_allowed_regex')) {
            allowed = Boolean(target.avatar && Array.isArray(ctx.extensionSettings.character_allowed_regex)
                && ctx.extensionSettings.character_allowed_regex.includes(target.avatar));
        } else if (isActiveTarget && typeof ctx?.regex?.getScriptsByType === 'function') {
            const allowedList = ctx.regex.getScriptsByType(types.SCOPED, { allowedOnly: true, clone: true }) || [];
            allowed = allowedList.length > 0 && scripts.length > 0;
        }
        return { exists: true, scripts, allowed, target };
    }

    if (scope === 'preset') {
        const requestedRef = presetRef && presetRef.name ? presetRef : null;
        const live = ctx?.presets?.getLive?.('openai');
        const targetRef = requestedRef ? cloneJson(requestedRef) : cloneJson(live?.ref);
        let body = null;
        if (live?.ref?.name && isPlainObject(live?.body) && (!targetRef || samePresetRef(live.ref, targetRef))) {
            body = live.body;
        } else if (targetRef && typeof ctx?.presets?.getStored === 'function') {
            const stored = ctx.presets.getStored(targetRef);
            if (isPlainObject(stored?.body)) body = stored.body;
        }
        return resolvePresetRegexScopeResult(ctx, targetRef, body, live);
    }

    return { exists: false, scripts: [], allowed: false };
}

export function findWorldEntry(entries, uid) {
    if (!isPlainObject(entries)) return null;
    const strUid = String(uid);
    if (Object.hasOwn(entries, strUid) && isPlainObject(entries[strUid]) && Number(entries[strUid].uid) === uid) {
        return { entryKey: strUid, entry: entries[strUid] };
    }
    for (const [entryKey, entry] of Object.entries(entries)) {
        if (isPlainObject(entry) && Number(entry.uid) === uid) {
            return { entryKey, entry };
        }
    }
    return null;
}

export function normalizePromptIdentifier(value, fallback = '') {
    return String(value ?? fallback ?? '').trim();
}

export function collectPromptOrderMatches(body, identifier) {
    const promptOrder = Array.isArray(body?.prompt_order) ? body.prompt_order : [];
    const matches = [];
    for (let gi = 0; gi < promptOrder.length; gi += 1) {
        const group = promptOrder[gi];
        if (!group || !Array.isArray(group.order)) continue;
        for (let ii = 0; ii < group.order.length; ii += 1) {
            const item = group.order[ii];
            if (item && normalizePromptIdentifier(item.identifier) === identifier) {
                matches.push({
                    groupIndex: gi,
                    characterId: group.character_id ?? null,
                    itemIndex: ii,
                    hadEnabled: Object.hasOwn(item, 'enabled'),
                    enabled: Object.hasOwn(item, 'enabled') ? Boolean(item.enabled) : true,
                });
            }
        }
    }
    return matches;
}

// ---------------------------------------------------------------------------
// Domain handlers: validate / describe / dedupeKey
// ---------------------------------------------------------------------------

function formatTierChoiceLabel(def, tierId) {
    const tierObj = def?.quickTiers?.tiers?.find(t => t.id === tierId);
    return tierObj ? resolveText(tierObj.label || tierObj.status || tierId) : String(tierId || '');
}

function formatFacetOptionLabel(def, facetId, optionId) {
    const facet = def?.quickTiers?.facets?.find(f => f.id === facetId);
    const opt = facet?.options?.find(o => o.id === optionId);
    return opt ? resolveText(opt.label || opt.id) : String(optionId || '');
}

function formatPresetLabel(presetValue) {
    const val = String(presetValue || '').trim();
    if (!val) return i18n('Follow default');
    if (val === CURRENT_PRESET_SENTINEL) return i18n('Follow active main preset');
    if (isBuiltinPresetRef(val)) {
        const meta = getBuiltinPresetMeta(val);
        if (meta?.id === 'plugin-only') return i18n('Built-in · plugin-only');
        if (meta?.id === 'agent-director') return i18n('Built-in · agent-director');
        return meta ? i18n(meta.titleKey) : val;
    }
    return val;
}

function resolveProfileLabel(cmState, kind, storedValue) {
    const val = String(storedValue || '').trim();
    if (!val) return i18n('Follow default');
    if (!cmState) return val;
    if (kind === 'embedding') {
        const match = cmState.embedProfiles.find(p => String(p?.id || '') === val);
        return match?.name ? String(match.name) : val;
    }
    if (kind === 'rerank') {
        const match = cmState.rerankProfiles.find(p => String(p?.id || '') === val);
        return match?.name ? String(match.name) : val;
    }
    const match = cmState.profiles.find(p => String(p?.name || '') === val);
    return match?.name ? String(match.name) : val;
}

function formatChatSettingValue(key, raw) {
    const spec = CHAT_SETTING_SPECS[key];
    if (!spec) return String(raw ?? '');
    if (spec.valueType === 'boolean') {
        return raw ? i18n('On') : i18n('Off');
    }
    if (raw === undefined || raw === null || raw === '') return '';
    return String(raw);
}

const DOMAIN_HANDLERS = {
    bundle: {
        validate(args, { ctx, registry }) {
            const bundleIds = SIMPLE_PRESET_BUNDLES.map(b => b.id);
            if (typeof args.bundle_id !== 'string' || !args.bundle_id.trim()) {
                return fail('unknown_bundle', 'bundle_id must be a known scenario bundle ID.', bundleIds);
            }
            const bundleId = args.bundle_id.trim();
            const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
            if (!bundle) {
                return fail('unknown_bundle', `Unknown scenario bundle "${bundleId}".`, bundleIds);
            }

            const quickMods = listQuickModules(registry);
            if (quickMods.length === 0) {
                return fail('no_quick_modules', 'No quick-tier modules are currently registered.');
            }

            const activeIds = [];
            let availableCount = 0;
            for (const [moduleId, expectation] of Object.entries(bundle.modules)) {
                const wantTier = isPlainObject(expectation) ? expectation.tier : expectation;
                const avail = moduleAvailability(moduleId, ctx, registry);
                if (!avail.available) {
                    if (wantTier === 'off') continue;
                    return fail(
                        'bundle_unavailable',
                        avail.disabled
                            ? `Extension "${moduleId}" is disabled.`
                            : `Required module "${moduleId}" is missing.`,
                    );
                }
                availableCount += 1;
                const req = tierRequirements(moduleId, wantTier, ctx, registry);
                if (!req.ok) {
                    return fail(
                        'bundle_unavailable',
                        `Required feature missing or disabled: ${req.missing.join(', ') || moduleId}.`,
                    );
                }
                if (wantTier !== offTierOf(avail.def.quickTiers)) {
                    activeIds.push(moduleId);
                }
            }

            if (availableCount === 0) {
                return fail('bundle_unavailable', 'None of the bundle modules are available.');
            }

            if (activeIds.length > 0) {
                const health = checkModules(activeIds, ctx, registry);
                for (const id of activeIds) {
                    const res = health[id];
                    if (!res?.ok) {
                        const detail = res?.missing?.length ? res.missing.join(', ') : id;
                        return fail('bundle_unavailable', `Feature check failed for "${detail}".`);
                    }
                }
            }

            return { ok: true, params: { bundle_id: bundle.id } };
        },

        dedupeKey() {
            return 'bundle';
        },

        describe(proposal, { ctx, registry }) {
            const bundleId = proposal?.params?.bundle_id;
            const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
            const title = bundle
                ? i18nFormat('Scenario · ${0}', i18n(bundle.titleKey))
                : i18nFormat('Scenario · ${0}', String(bundleId || ''));
            if (!bundle) {
                return {
                    title,
                    before: proposal?.preview?.before || '',
                    after: proposal?.preview?.after || '',
                };
            }

            const sep = listSeparator();
            const beforeParts = [];
            const afterParts = [];
            for (const [moduleId, expectation] of Object.entries(bundle.modules)) {
                const avail = moduleAvailability(moduleId, ctx, registry);
                if (!avail.available) continue;
                const def = avail.def;
                const modTitle = resolveText(def.quickTiers?.label || def.title);
                const info = describeQuickTiers(def);
                beforeParts.push(`${modTitle}: ${info.statusText || i18n('Custom configuration')}`);

                const wantTier = isPlainObject(expectation) ? expectation.tier : expectation;
                const targetParts = [formatTierChoiceLabel(def, wantTier)];
                if (isPlainObject(expectation?.facets)) {
                    for (const [facetId, want] of Object.entries(expectation.facets)) {
                        if (typeof want === 'string') {
                            targetParts.push(formatFacetOptionLabel(def, facetId, want));
                        }
                    }
                }
                afterParts.push(`${modTitle}: ${targetParts.filter(Boolean).join(' · ')}`);
            }

            return {
                title,
                before: beforeParts.length ? beforeParts.join(sep) : (proposal?.preview?.before || ''),
                after: afterParts.length ? afterParts.join(sep) : i18n(bundle.titleKey),
            };
        },
    },

    feature_setting: {
        validate(args, { ctx, registry }) {
            const quickDefs = listQuickModules(registry);
            const quickIds = quickDefs.map(d => d.id);
            const feature = typeof args.feature === 'string' ? args.feature.trim() : '';
            if (!feature) {
                return fail('unknown_feature', 'feature is required.', quickIds);
            }
            const avail = moduleAvailability(feature, ctx, registry);
            if (avail.disabled) {
                return fail('feature_disabled', `Extension "${feature}" is disabled.`);
            }
            const def = getModule(feature, registry);
            if (!def?.quickTiers) {
                return fail('unknown_feature', `Unknown quick-tier feature "${feature}".`, quickIds);
            }

            const hasTier = Object.hasOwn(args, 'tier') && args.tier !== undefined;
            const hasOption = Object.hasOwn(args, 'option') && args.option !== undefined;
            const hasOptionValue = Object.hasOwn(args, 'option_value') && args.option_value !== undefined;
            const hasAction = Object.hasOwn(args, 'action') && args.action !== undefined;
            const hasActionValue = Object.hasOwn(args, 'action_value') && args.action_value !== undefined;

            if (hasOptionValue && !hasOption) {
                return fail('invalid_args', 'option is required when option_value is provided.');
            }
            if (hasActionValue && !hasAction) {
                return fail('invalid_args', 'action is required when action_value is provided.');
            }
            if (!hasTier && !hasOption && !hasAction) {
                return fail('invalid_args', 'At least one of tier, option, or action must be specified.');
            }

            const params = { feature };

            if (hasTier) {
                if (typeof args.tier !== 'string' || !args.tier.trim()) {
                    return fail('invalid_type', 'tier must be a non-empty string.');
                }
                const tier = args.tier.trim();
                const visibleTiers = (def.quickTiers.tiers || []).filter(t => !t.hidden).map(t => t.id);
                if (!visibleTiers.includes(tier)) {
                    return fail('invalid_tier', `Invalid tier "${tier}" for "${feature}".`, visibleTiers);
                }
                const req = tierRequirements(feature, tier, ctx, registry);
                if (!req.ok) {
                    return fail('missing_requirement', `Required feature missing or disabled: ${req.missing.join(', ') || feature}.`);
                }
                if (tier !== offTierOf(def.quickTiers)) {
                    const health = checkModules([feature], ctx, registry);
                    if (!health[feature]?.ok) {
                        const detail = health[feature]?.missing?.length ? health[feature].missing.join(', ') : feature;
                        return fail('feature_check_failed', `Feature check failed for "${feature}" (${detail}).`);
                    }
                }
                params.tier = tier;
            }

            if (hasOption) {
                if (typeof args.option !== 'string' || !args.option.trim()) {
                    return fail('invalid_type', 'option must be a non-empty string.');
                }
                const option = args.option.trim();
                const facets = Array.isArray(def.quickTiers.facets) ? def.quickTiers.facets : [];
                const facet = facets.find(f => f.id === option);
                if (!facet) {
                    return fail('invalid_option', `Unknown option "${option}" for "${feature}".`, facets.map(f => f.id));
                }
                const visibleOpts = (facet.options || []).filter(o => !o.hidden).map(o => o.id);
                if (typeof args.option_value !== 'string' || !visibleOpts.includes(args.option_value)) {
                    return fail(
                        'invalid_option_value',
                        `Invalid option_value "${String(args.option_value ?? '')}" for "${option}" on "${feature}".`,
                        visibleOpts,
                    );
                }
                params.option = option;
                params.option_value = args.option_value;
            }

            if (hasAction) {
                if (typeof args.action !== 'string' || !args.action.trim()) {
                    return fail('invalid_type', 'action must be a non-empty string.');
                }
                const action = args.action.trim();
                const actions = Array.isArray(def.quickTiers.actions) ? def.quickTiers.actions : [];
                const act = actions.find(a => a.id === action);
                if (!act) {
                    return fail('invalid_action', `Unknown action "${action}" for "${feature}".`, actions.map(a => a.id));
                }
                if (hasActionValue && typeof args.action_value !== 'string') {
                    return fail('invalid_type', 'action_value must be a string.');
                }
                const actionValue = hasActionValue ? args.action_value : '';
                if (typeof act.validate === 'function' && !act.validate(actionValue)) {
                    return fail('invalid_action_value', `Invalid action_value for action "${action}" on "${feature}".`);
                }
                params.action = action;
                if (hasActionValue) {
                    params.action_value = args.action_value;
                }
            }

            return { ok: true, params };
        },

        dedupeKey(proposal) {
            const p = proposal?.params || {};
            const dims = [];
            if (p.tier !== undefined) dims.push('tier');
            if (p.option !== undefined) dims.push(`option:${p.option}`);
            if (p.action !== undefined) dims.push(`action:${p.action}`);
            return `feature_setting:${p.feature || ''}:${dims.join('+')}`;
        },

        describe(proposal, { registry }) {
            const p = proposal?.params || {};
            const def = getModule(p.feature, registry);
            const modTitle = def ? resolveText(def.quickTiers?.label || def.title) : String(p.feature || '');
            const title = i18nFormat('Feature · ${0}', modTitle);
            if (!def?.quickTiers) {
                return {
                    title,
                    before: proposal?.preview?.before || '',
                    after: proposal?.preview?.after || '',
                };
            }

            const beforeParts = [];
            const afterParts = [];

            if (p.tier !== undefined) {
                const info = describeQuickTiers(def);
                const curTier = detectQuickTier(def);
                beforeParts.push(info.statusText || (curTier ? formatTierChoiceLabel(def, curTier) : i18n('Custom configuration')));
                afterParts.push(formatTierChoiceLabel(def, p.tier));
            }
            if (p.option !== undefined) {
                const curOpt = detectFacet(def, p.option);
                beforeParts.push(curOpt ? formatFacetOptionLabel(def, p.option, curOpt) : i18n('Custom configuration'));
                afterParts.push(formatFacetOptionLabel(def, p.option, p.option_value));
            }
            if (p.action !== undefined) {
                const act = (def.quickTiers.actions || []).find(a => a.id === p.action);
                const actDesc = act && typeof act.describe === 'function'
                    ? resolveText(() => act.describe(p.action_value ?? ''))
                    : `${act ? resolveText(act.label) : p.action}: ${p.action_value ?? ''}`;
                if (!p.tier && !p.option) {
                    beforeParts.push(i18n('Current settings'));
                }
                afterParts.push(actDesc);
            }

            return {
                title,
                before: beforeParts.join(' · '),
                after: afterParts.join(' · '),
            };
        },
    },

    chat_setting: {
        validate(args, { ctx }) {
            if (!isPlainObject(ctx?.chatCompletionSettings)) {
                return fail('unavailable', 'Chat completion settings are unavailable.');
            }
            const validKeys = Object.keys(CHAT_SETTING_SPECS);
            if (typeof args.key !== 'string' || !Object.hasOwn(CHAT_SETTING_SPECS, args.key)) {
                return fail('unknown_key', `Unknown chat setting key "${String(args.key ?? '')}".`, validKeys);
            }
            const spec = CHAT_SETTING_SPECS[args.key];
            if (spec.valueType === 'boolean') {
                if (typeof args.value !== 'boolean') {
                    return fail('invalid_type', `${args.key} requires a boolean value.`, [true, false]);
                }
            } else {
                if (typeof args.value !== 'number' || !Number.isFinite(args.value)) {
                    return fail('invalid_type', `${args.key} requires a finite number.`);
                }
                if (args.key === 'temperature') {
                    const bounds = readTemperatureBounds();
                    if (args.value < bounds.min || (bounds.hasMax && args.value > bounds.max)) {
                        return fail(
                            'out_of_range',
                            bounds.hasMax
                                ? `temperature must be between ${bounds.min} and ${bounds.max}.`
                                : `temperature must be >= ${bounds.min}.`,
                            bounds.hasMax ? { min: bounds.min, max: bounds.max } : { min: bounds.min },
                        );
                    }
                } else if (args.value < spec.min) {
                    return fail(
                        'out_of_range',
                        `${args.key} must be >= ${spec.min}.`,
                        { min: spec.min },
                    );
                }
            }

            return {
                ok: true,
                params: {
                    key: args.key,
                    value: args.value,
                },
            };
        },

        dedupeKey(proposal) {
            return `chat_setting:${proposal?.params?.key || ''}`;
        },

        describe(proposal, { ctx }) {
            const key = proposal?.params?.key;
            const spec = CHAT_SETTING_SPECS[key];
            const label = spec ? i18n(spec.labelKey) : String(key || '');
            const title = i18nFormat('Chat setting · ${0}', label);
            const liveVal = spec && isPlainObject(ctx?.chatCompletionSettings)
                ? ctx.chatCompletionSettings[spec.runtimeKey]
                : undefined;
            return {
                title,
                before: liveVal !== undefined ? formatChatSettingValue(key, liveVal) : (proposal?.preview?.before || ''),
                after: formatChatSettingValue(key, proposal?.params?.value),
            };
        },
    },

    model_assignment: {
        validate(args, { ctx, registry, isPreflight = false }) {
            const slots = listAiSlots(registry);
            const validTargets = ['auxiliary', 'workbench_default', ...slots.map(s => s.id)];
            const target = typeof args.target === 'string' ? args.target.trim() : '';
            if (!target || !validTargets.includes(target)) {
                return fail('unknown_target', `Unknown model assignment target "${target}".`, validTargets);
            }

            const slot = (target !== 'auxiliary' && target !== 'workbench_default')
                ? slots.find(s => s.id === target) || null
                : null;

            const hasProfileName = Object.hasOwn(args, 'profile_name') && args.profile_name !== undefined;
            const hasProfileId = Object.hasOwn(args, 'profile_id') && args.profile_id !== undefined;
            const hasPreset = Object.hasOwn(args, 'preset_name') && args.preset_name !== undefined;
            const hasProfile = hasProfileName || hasProfileId || (isPreflight && args.has_profile === true);

            if (!hasProfile && !hasPreset) {
                return fail('invalid_args', 'Specify at least one of profile_name, profile_id, or preset_name.');
            }
            if (hasProfileName && typeof args.profile_name !== 'string') {
                return fail('invalid_type', 'profile_name must be a string.');
            }
            if (hasProfileId && typeof args.profile_id !== 'string') {
                return fail('invalid_type', 'profile_id must be a string.');
            }
            if (hasPreset && typeof args.preset_name !== 'string') {
                return fail('invalid_type', 'preset_name must be a string.');
            }

            if (slot && hasProfile && !slot.connection) {
                return fail('unsupported_slot_part', `Slot "${target}" does not have a connection field.`);
            }
            if (slot && hasPreset && !slot.preset) {
                return fail('unsupported_slot_part', `Slot "${target}" does not have a preset field.`);
            }

            if (target === 'auxiliary') {
                const cmApi = ctx?.getExtensionApi?.('connection-manager');
                if (typeof cmApi?.setAuxiliaryConfig !== 'function') {
                    return fail('connection_manager_unavailable', 'Connection Manager is unavailable.');
                }
            }

            const kind = slot ? (slot.connection?.kind || 'chat') : 'chat';
            const params = {
                target,
                kind,
                has_profile: Boolean(hasProfile),
                has_preset: Boolean(hasPreset),
            };

            if (hasProfile) {
                const rawId = isPreflight && args.resolved_profile_id !== undefined
                    ? String(args.resolved_profile_id || '').trim()
                    : (hasProfileId ? args.profile_id.trim() : '');
                const rawName = hasProfileName ? args.profile_name.trim() : '';

                const isExplicitClear = (isPreflight && args.profile_value === '')
                    || (!isPreflight && rawId === '' && rawName === '');

                if (isExplicitClear) {
                    params.profile_value = '';
                    params.profile_label = '';
                    params.resolved_profile_id = '';
                } else {
                    const cmState = getConnectionManagerState(ctx);
                    if (!cmState) {
                        return fail('connection_manager_unavailable', 'Connection Manager is unavailable.');
                    }
                    const list = kind === 'embedding'
                        ? cmState.embedProfiles
                        : (kind === 'rerank' ? cmState.rerankProfiles : cmState.profiles);
                    const validOpts = list.map(p => ({ id: String(p?.id || ''), name: String(p?.name || ''), model: String(p?.model || '') }));

                    let matched = null;
                    if (rawId) {
                        const byId = list.filter(p => String(p?.id || '') === rawId);
                        if (byId.length === 0) {
                            return fail('unknown_profile', `Profile with id "${rawId}" was not found for ${kind}.`, validOpts);
                        }
                        if (rawName && String(byId[0]?.name || '') !== rawName) {
                            return fail('invalid_args', `profile_id "${rawId}" does not match profile_name "${rawName}".`);
                        }
                        matched = byId[0];
                    } else {
                        const byName = list.filter(p => String(p?.name || '') === rawName);
                        if (byName.length === 0) {
                            return fail('unknown_profile', `Profile "${rawName}" was not found for ${kind}.`, validOpts);
                        }
                        if (byName.length > 1) {
                            return fail(
                                'ambiguous_profile',
                                `Multiple ${kind} profiles share the name "${rawName}". Specify profile_id.`,
                                byName.map(p => ({ id: String(p?.id || ''), name: String(p?.name || ''), model: String(p?.model || '') })),
                            );
                        }
                        matched = byName[0];
                    }

                    params.resolved_profile_id = String(matched.id || '');
                    params.profile_label = String(matched.name || matched.id || '');
                    params.profile_value = (kind === 'embedding' || kind === 'rerank')
                        ? String(matched.id || '')
                        : String(matched.name || '');
                }
            }

            if (hasPreset) {
                const trimmedPreset = args.preset_name.trim();
                const userPresets = listOpenAiPresetNames(ctx);
                const builtinRefs = listBuiltinPresetRefs(ctx);
                const validPreset = trimmedPreset === ''
                    || trimmedPreset === CURRENT_PRESET_SENTINEL
                    || isValidBuiltinPreset(ctx, trimmedPreset)
                    || userPresets.includes(trimmedPreset);
                if (!validPreset) {
                    return fail(
                        'unknown_preset',
                        `Unknown preset "${trimmedPreset}".`,
                        ['', CURRENT_PRESET_SENTINEL, ...builtinRefs, ...userPresets],
                    );
                }
                params.preset_name = trimmedPreset;
            }

            return { ok: true, params };
        },

        dedupeKey(proposal) {
            const p = proposal?.params || {};
            const parts = [];
            if (p.has_profile) parts.push('connection');
            if (p.has_preset) parts.push('preset');
            return `model_assignment:${p.target || ''}:${parts.join('+')}`;
        },

        describe(proposal, { ctx, registry }) {
            const p = proposal?.params || {};
            const target = p.target;
            const slots = listAiSlots(registry);
            const slot = slots.find(s => s.id === target) || null;
            const targetLabel = target === 'auxiliary'
                ? i18n('Global auxiliary model')
                : (target === 'workbench_default' ? i18n('Workbench AI') : (slot?.label || String(target || '')));
            const title = i18nFormat('Model assignment · ${0}', targetLabel);

            const cmState = getConnectionManagerState(ctx);
            let curConn = '';
            let curPreset = '';
            if (target === 'auxiliary') {
                curConn = cmState?.auxiliaryProfile || '';
                curPreset = cmState?.auxiliaryPreset || '';
            } else if (target === 'workbench_default') {
                const wb = readWorkbenchAiDefault(ctx);
                curConn = wb.connection;
                curPreset = wb.preset;
            } else if (slot) {
                curConn = slot.connection?.value || '';
                curPreset = slot.preset?.value || '';
            }

            const beforeParts = [];
            const afterParts = [];
            if (p.has_profile) {
                beforeParts.push(resolveProfileLabel(cmState, p.kind, curConn));
                afterParts.push(p.profile_label ? p.profile_label : i18n('Follow default'));
            }
            if (p.has_preset) {
                beforeParts.push(formatPresetLabel(curPreset));
                afterParts.push(formatPresetLabel(p.preset_name));
            }

            return {
                title,
                before: beforeParts.join(' · '),
                after: afterParts.join(' · '),
            };
        },
    },

    toggle_item: {
        async validate(args, { ctx, isPreflight = false }) {
            const domain = typeof args.domain === 'string' ? args.domain.trim() : '';
            if (!TOGGLE_DOMAINS.includes(domain)) {
                return fail('unknown_domain', `Unknown toggle_item domain "${domain}".`, TOGGLE_DOMAINS);
            }
            if (typeof args.enabled !== 'boolean') {
                return fail('invalid_type', 'enabled must be a boolean.', [true, false]);
            }

            if (domain === 'regex') {
                const hasScope = Object.hasOwn(args, 'scope') && args.scope !== undefined;
                let scope = '';
                if (hasScope) {
                    if (typeof args.scope !== 'string' || !REGEX_SCOPES.includes(args.scope.trim())) {
                        return fail('invalid_scope', `Invalid regex scope "${String(args.scope ?? '')}".`, REGEX_SCOPES);
                    }
                    scope = args.scope.trim();
                }

                const scriptId = typeof args.script_id === 'string' ? args.script_id.trim() : '';
                const scriptName = typeof args.script_name === 'string' ? args.script_name.trim() : '';
                if (Object.hasOwn(args, 'script_id') && args.script_id !== undefined && typeof args.script_id !== 'string') {
                    return fail('invalid_type', 'script_id must be a string.');
                }
                if (Object.hasOwn(args, 'script_name') && args.script_name !== undefined && typeof args.script_name !== 'string') {
                    return fail('invalid_type', 'script_name must be a string.');
                }
                if (!scriptId && !scriptName) {
                    return fail('invalid_args', 'Specify script_id or script_name for regex domain.');
                }

                if (scope) {
                    const info = await readRegexScopeScriptsAsync(ctx, scope);
                    if (!info.exists && info.missingReason === 'no_character') {
                        return fail('no_character', 'No active character is selected in this chat.');
                    }
                    if (!info.exists && info.missingReason === 'no_preset') {
                        return fail('no_preset', 'No active OpenAI preset is selected.');
                    }
                    if (isPreflight && scope === 'character' && args.avatar && info.target?.avatar !== args.avatar) {
                        return fail('character_changed', `Active character changed since this regex toggle was proposed (expected "${args.avatar}").`);
                    }
                    if (isPreflight && scope === 'preset' && args.preset_ref && !samePresetRef(info.presetRef, args.preset_ref)) {
                        return fail('preset_changed', `Active OpenAI preset changed since this regex toggle was proposed (expected "${args.preset_ref.name || ''}").`);
                    }
                }

                const scopesToSearch = scope ? [scope] : REGEX_SCOPES;
                const allCandidates = [];
                const matches = [];
                for (const sc of scopesToSearch) {
                    const info = await readRegexScopeScriptsAsync(ctx, sc);
                    if (!info.exists) continue;
                    info.scripts.forEach((s, index) => {
                        if (!s || typeof s !== 'object') return;
                        const id = String(s.id || '').trim();
                        const name = String(s.scriptName || '').trim();
                        allCandidates.push({ scope: sc, id, name });
                        const idMatch = scriptId ? id === scriptId : true;
                        const nameMatch = scriptId
                            ? (scriptName ? name === scriptName : true)
                            : name === scriptName;
                        if (idMatch && nameMatch) {
                            matches.push({
                                scope: sc,
                                index,
                                id,
                                name,
                                disabled: Boolean(s.disabled),
                                allowed: info.allowed,
                                presetRef: info.presetRef || null,
                                avatar: info.target?.avatar || '',
                            });
                        }
                    });
                }

                if (matches.length === 0) {
                    return fail(
                        'not_found',
                        `Regex script "${scriptId || scriptName}" was not found.`,
                        allCandidates,
                    );
                }
                if (matches.length > 1) {
                    return fail(
                        'ambiguous_script',
                        `Multiple regex scripts matched "${scriptId || scriptName}". Specify scope or script_id.`,
                        matches.map(m => ({ scope: m.scope, id: m.id, name: m.name })),
                    );
                }

                const hit = matches[0];
                return {
                    ok: true,
                    params: {
                        domain: 'regex',
                        scope: hit.scope,
                        script_id: hit.id,
                        script_name: hit.name,
                        index: hit.index,
                        enabled: args.enabled,
                        ...(hit.avatar ? { avatar: hit.avatar } : {}),
                        ...(hit.presetRef ? { preset_ref: hit.presetRef } : {}),
                    },
                };
            }

            if (domain === 'world_entry') {
                if (typeof args.book !== 'string' || !args.book.trim()) {
                    return fail('invalid_args', 'book must be a non-empty world book name.');
                }
                const book = args.book.trim();
                if (typeof args.uid !== 'number' || !Number.isInteger(args.uid) || args.uid < 0) {
                    return fail('invalid_args', 'uid must be a non-negative integer.');
                }

                let addKeys = [];
                if (Object.hasOwn(args, 'add_keys') && args.add_keys !== undefined) {
                    if (!Array.isArray(args.add_keys) || args.add_keys.some(k => typeof k !== 'string')) {
                        return fail('invalid_type', 'add_keys must be an array of strings.');
                    }
                    const seen = new Set();
                    for (const rawKey of args.add_keys) {
                        const trimmed = rawKey.trim();
                        if (!trimmed) {
                            return fail('invalid_args', 'add_keys entries must be non-empty strings.');
                        }
                        if (!seen.has(trimmed)) {
                            seen.add(trimmed);
                            addKeys.push(trimmed);
                        }
                    }
                }

                if (typeof ctx?.loadWorldInfo !== 'function') {
                    return fail('unavailable', 'World info loader is unavailable.');
                }
                const data = await ctx.loadWorldInfo(book);
                if (!isPlainObject(data) || !isPlainObject(data.entries)) {
                    return fail(
                        'book_not_found',
                        `World book "${book}" was not found or is unreadable.`,
                        typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [],
                    );
                }
                const hit = findWorldEntry(data.entries, args.uid);
                if (!hit) {
                    const availableEntries = Object.values(data.entries)
                        .filter(e => isPlainObject(e))
                        .map(e => ({ uid: e.uid, title: String(e.comment || (Array.isArray(e.key) ? e.key[0] : '') || `#${e.uid}`) }));
                    return fail('entry_not_found', `World entry uid=${args.uid} was not found in "${book}".`, availableEntries);
                }

                const entryTitle = String(hit.entry.comment || (Array.isArray(hit.entry.key) ? hit.entry.key[0] : '') || `#${args.uid}`);
                return {
                    ok: true,
                    params: {
                        domain: 'world_entry',
                        book,
                        uid: args.uid,
                        entry_title: entryTitle,
                        enabled: args.enabled,
                        ...(addKeys.length > 0 ? { add_keys: addKeys } : {}),
                    },
                    stagingPreviewBefore: hit.entry.disable ? i18n('Off') : i18n('On'),
                };
            }

            // domain === 'preset_entry'
            const snapshot = ctx?.presets?.getLive?.('openai');
            if (!snapshot?.ref?.name || !isPlainObject(snapshot.body)) {
                return fail('no_preset', 'No active OpenAI preset is selected or readable.');
            }
            if (isPreflight && args.preset_ref && !samePresetRef(snapshot.ref, args.preset_ref)) {
                return fail(
                    'preset_changed',
                    `Active OpenAI preset changed from "${args.preset_ref.name || ''}" to "${snapshot.ref.name || ''}".`,
                );
            }
            const liveBody = snapshot.body._summary === true
                ? await loadHydratedPresetBody(ctx, snapshot.ref)
                : snapshot.body;
            if (!isPlainObject(liveBody)) {
                return fail('no_preset', 'No active OpenAI preset is selected or readable.');
            }
            const identifier = typeof args.identifier === 'string' ? args.identifier.trim() : '';
            const entryName = typeof args.entry_name === 'string' ? args.entry_name.trim() : '';
            if (Object.hasOwn(args, 'identifier') && args.identifier !== undefined && typeof args.identifier !== 'string') {
                return fail('invalid_type', 'identifier must be a string.');
            }
            if (Object.hasOwn(args, 'entry_name') && args.entry_name !== undefined && typeof args.entry_name !== 'string') {
                return fail('invalid_type', 'entry_name must be a string.');
            }
            if (!identifier && !entryName) {
                return fail('invalid_args', 'Specify identifier or entry_name for preset_entry domain.');
            }

            const prompts = Array.isArray(liveBody.prompts) ? liveBody.prompts : [];
            const availableOptions = prompts
                .filter(p => isPlainObject(p) && !p.marker)
                .map(p => ({ identifier: normalizePromptIdentifier(p.identifier, p.id), name: String(p.name || '') }));

            let resolvedId = identifier;
            let resolvedName = entryName;

            if (identifier) {
                const promptHit = prompts.find(p => isPlainObject(p) && normalizePromptIdentifier(p.identifier, p.id) === identifier);
                const orderHits = collectPromptOrderMatches(liveBody, identifier);
                if (!promptHit && orderHits.length === 0) {
                    return fail('not_found', `Preset entry "${identifier}" was not found.`, availableOptions);
                }
                if (promptHit && entryName && String(promptHit.name || '').trim() !== entryName) {
                    return fail('invalid_args', `identifier "${identifier}" does not match entry_name "${entryName}".`);
                }
                resolvedName = promptHit ? String(promptHit.name || '').trim() : entryName;
            } else {
                const byName = prompts.filter(p => isPlainObject(p) && String(p.name || '').trim() === entryName);
                if (byName.length === 0) {
                    return fail('not_found', `Preset entry "${entryName}" was not found.`, availableOptions);
                }
                if (byName.length > 1) {
                    return fail(
                        'ambiguous_entry',
                        `Multiple preset entries share the name "${entryName}". Specify identifier.`,
                        byName.map(p => ({ identifier: normalizePromptIdentifier(p.identifier, p.id), name: String(p.name || '') })),
                    );
                }
                resolvedId = normalizePromptIdentifier(byName[0].identifier, byName[0].id);
                resolvedName = String(byName[0].name || '').trim();
            }

            const orderMatches = resolvedId ? collectPromptOrderMatches(liveBody, resolvedId) : [];
            if (orderMatches.length === 0) {
                return fail(
                    'not_in_prompt_order',
                    `Preset entry "${resolvedName || resolvedId}" (${resolvedId}) is not present in prompt_order.`,
                );
            }

            return {
                ok: true,
                params: {
                    domain: 'preset_entry',
                    preset_ref: cloneJson(snapshot.ref),
                    identifier: resolvedId,
                    entry_name: resolvedName,
                    enabled: args.enabled,
                },
            };
        },

        dedupeKey(proposal) {
            const p = proposal?.params || {};
            if (p.domain === 'regex') {
                const idPart = p.script_id ? p.script_id : `idx:${p.index}:${p.script_name || ''}`;
                return `toggle_item:regex:${p.scope || ''}:${idPart}`;
            }
            if (p.domain === 'world_entry') {
                return `toggle_item:world_entry:${p.book || ''}:${p.uid ?? ''}`;
            }
            if (p.domain === 'preset_entry') {
                const ref = p.preset_ref || {};
                const origin = ref.origin?.kind === 'character' ? `character:${ref.origin.avatar || ''}` : 'global';
                return `toggle_item:preset_entry:${origin}:${ref.name || ''}:${p.identifier || ''}`;
            }
            return `toggle_item:${p.domain || ''}`;
        },

        describe(proposal, { ctx }) {
            const p = proposal?.params || {};
            if (p.domain === 'regex') {
                const info = readRegexScopeScripts(ctx, p.scope, {
                    avatar: p.avatar || '',
                    presetRef: p.preset_ref || null,
                });
                const script = info.scripts.find((s, i) => (p.script_id ? String(s?.id || '').trim() === p.script_id : i === p.index));
                const name = String(script?.scriptName || '').trim() || p.script_name || p.script_id || '';
                const title = i18nFormat('Regex script · ${0}', name);
                const before = script
                    ? (script.disabled ? i18n('Off') : i18n('On'))
                    : (proposal?.preview?.before || '');
                const after = p.enabled ? i18n('On') : i18n('Off');
                let note;
                if (p.scope === 'character' && info.exists && !info.allowed) {
                    note = i18n('Character regex allowlist is currently disabled, so this script will remain inactive until character regexes are allowed.');
                } else if (p.scope === 'preset' && info.exists && !info.allowed) {
                    note = i18n('Preset regex allowlist is currently disabled, so this script will remain inactive until preset regexes are allowed.');
                } else if (!info.exists && proposal?.preview?.note) {
                    note = proposal.preview.note;
                }
                return { title, before, after, ...(note ? { note } : {}) };
            }

            if (p.domain === 'world_entry') {
                const label = p.entry_title ? `${p.book} · ${p.entry_title}` : `${p.book} #${p.uid}`;
                const title = i18nFormat('World book entry · ${0}', label);
                const before = proposal?.preview?.before || '';
                const afterBase = p.enabled ? i18n('On') : i18n('Off');
                const addKeys = Array.isArray(p.add_keys) ? p.add_keys : [];
                const after = addKeys.length > 0
                    ? `${afterBase} · ${i18nFormat('Add keywords: ${0}', addKeys.join(', '))}`
                    : afterBase;
                return { title, before, after };
            }

            if (p.domain === 'preset_entry') {
                const live = ctx?.presets?.getLive?.('openai');
                const isLive = Boolean(live && samePresetRef(live.ref, p.preset_ref));
                const stored = (!isLive && typeof ctx?.presets?.getStored === 'function')
                    ? ctx.presets.getStored(p.preset_ref)
                    : null;
                const rawBody = (isLive ? live.body : stored?.body) || null;
                const body = (isPlainObject(rawBody) && rawBody._summary !== true) ? rawBody : null;
                const promptMeta = (Array.isArray(body?.prompts) ? body.prompts : [])
                    .find(item => isPlainObject(item) && normalizePromptIdentifier(item.identifier, item.id) === p.identifier);
                const entryLabel = String(promptMeta?.name || '').trim() || p.entry_name || p.identifier || '';
                const title = i18nFormat('Preset entry · ${0}', entryLabel);

                let before = proposal?.preview?.before || '';
                if (body) {
                    const matches = collectPromptOrderMatches(body, p.identifier);
                    if (matches.length > 0) {
                        const states = new Set(matches.map(m => m.enabled));
                        if (states.size === 1) {
                            before = matches[0].enabled ? i18n('On') : i18n('Off');
                        } else {
                            const summary = matches.map(m => `${m.characterId ?? 'default'}:${m.enabled ? i18n('On') : i18n('Off')}`).join(', ');
                            before = i18nFormat('Mixed (${0})', summary);
                        }
                    }
                }
                return {
                    title,
                    before,
                    after: p.enabled ? i18n('On') : i18n('Off'),
                };
            }

            return {
                title: String(p.domain || ''),
                before: '',
                after: p.enabled ? i18n('On') : i18n('Off'),
            };
        },
    },
};

const TOOL_TO_DOMAIN = Object.freeze({
    wb_propose_bundle: 'bundle',
    wb_propose_feature_setting: 'feature_setting',
    wb_propose_chat_setting: 'chat_setting',
    wb_propose_model_assignment: 'model_assignment',
    wb_propose_toggle_item: 'toggle_item',
});

/**
 * Builds the privacy-gated array of domain-split Ask proposal tool definitions.
 * @param {{ sources?: object, registry?: object|null, ctx?: object|null }} [options]
 * @returns {Array<object>}
 */
export function buildAskProposalTools({ sources = {}, registry = null, ctx = null } = {}) {
    const reg = resolveRegistry(registry);
    const resolvedCtx = resolveCtx(ctx);
    const allow = (key) => !sources || sources[key] !== false;
    const tools = [];

    const quickModules = listQuickModules(reg);
    const quickModuleIds = quickModules.map(d => d.id);

    if (allow('plugins') && quickModuleIds.length > 0) {
        const bundleIds = SIMPLE_PRESET_BUNDLES.map(b => b.id);
        const bundleDesc = SIMPLE_PRESET_BUNDLES.map(b => `${b.id} (${b.titleKey})`).join('; ');
        tools.push(makeToolDef(
            'wb_propose_bundle',
            `Propose applying an out-of-the-box scenario setup bundle for user approval. Available bundles: ${bundleDesc}.`,
            {
                bundle_id: { type: 'string', enum: bundleIds, description: 'Scenario bundle ID.' },
                reason: { type: 'string', minLength: 1, description: 'Why this bundle addresses the user request.' },
            },
            ['bundle_id', 'reason'],
        ));

        tools.push(makeToolDef(
            'wb_propose_feature_setting',
            'Propose changing a registered feature quick tier, facet option, or quick action for user approval. At least one of tier, option, or action is required.',
            {
                feature: { type: 'string', enum: quickModuleIds, description: 'Registered quick-tier module ID.' },
                tier: { type: 'string', description: 'Non-hidden tier ID supported by the selected feature.' },
                option: { type: 'string', description: 'Facet option dimension ID supported by the selected feature.' },
                option_value: { type: 'string', description: 'Option value ID when option is specified.' },
                action: { type: 'string', description: 'Quick action ID supported by the selected feature.' },
                action_value: { type: 'string', description: 'String input for the quick action.' },
                reason: { type: 'string', minLength: 1, description: 'Why this feature setting change is proposed.' },
            },
            ['feature', 'reason'],
        ));
    }

    if (allow('content')) {
        tools.push(makeToolDef(
            'wb_propose_chat_setting',
            'Propose updating a Chat Completion parameter (boolean for function_calling/stream_openai/show_thoughts; finite number for temperature/openai_max_tokens/openai_max_context) for user approval.',
            {
                key: { type: 'string', enum: Object.keys(CHAT_SETTING_SPECS), description: 'Chat completion setting key.' },
                value: {
                    anyOf: [{ type: 'boolean' }, { type: 'number' }],
                    description: 'Target setting value (strict boolean or finite number).',
                },
                reason: { type: 'string', minLength: 1, description: 'Why this setting change is proposed.' },
            },
            ['key', 'value', 'reason'],
        ));
    }

    if (allow('plugins')) {
        const aiSlots = listAiSlots(reg);
        const targetIds = ['auxiliary', 'workbench_default', ...aiSlots.map(s => s.id)];
        tools.push(makeToolDef(
            'wb_propose_model_assignment',
            `Propose assigning a model connection profile and/or generation preset to a target for user approval. Valid targets: ${targetIds.join(', ')}.`,
            {
                target: { type: 'string', enum: targetIds, description: 'Target slot ID, "auxiliary", or "workbench_default".' },
                profile_name: { type: 'string', description: 'Connection profile name (pass empty string "" to follow default).' },
                profile_id: { type: 'string', description: 'Connection profile ID (required when multiple embedding/rerank profiles share a name).' },
                preset_name: { type: 'string', description: 'OpenAI preset name, built-in ref, "luker:current-preset", or "" to follow default.' },
                reason: { type: 'string', minLength: 1, description: 'Why this model assignment is proposed.' },
            },
            ['target', 'reason'],
        ));
    }

    if (allow('content')) {
        tools.push(makeToolDef(
            'wb_propose_toggle_item',
            'Propose enabling or disabling a regex script, world book entry (optionally appending keywords), or active OpenAI preset prompt entry for user approval.',
            {
                domain: { type: 'string', enum: TOGGLE_DOMAINS, description: 'Item domain.' },
                enabled: { type: 'boolean', description: 'Desired enabled state.' },
                scope: { type: 'string', enum: REGEX_SCOPES, description: 'Regex scope (global/character/preset); omit only if name/id is unambiguous.' },
                script_id: { type: 'string', description: 'Regex script ID (for domain="regex").' },
                script_name: { type: 'string', description: 'Exact regex script name (for domain="regex").' },
                book: { type: 'string', description: 'World book name (required for domain="world_entry").' },
                uid: { type: 'integer', description: 'World entry UID (required for domain="world_entry").' },
                add_keys: { type: 'array', items: { type: 'string' }, description: 'Optional activation keywords to append (for domain="world_entry").' },
                identifier: { type: 'string', description: 'Prompt entry identifier (for domain="preset_entry").' },
                entry_name: { type: 'string', description: 'Exact prompt entry name (for domain="preset_entry").' },
                reason: { type: 'string', minLength: 1, description: 'Why this toggle is proposed.' },
            },
            ['domain', 'enabled', 'reason'],
        ));
    }

    void resolvedCtx;
    return tools;
}

/**
 * Validates tool arguments against live state and stages a JSON-serializable proposal without mutating disk state.
 * @param {string} toolName
 * @param {object} args
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 * @returns {Promise<{ ok: true, proposal: object } | { ok: false, code: string, error: string, valid_options?: any }>}
 */
export async function validateAndStageProposal(toolName, args, { ctx = null, registry = null } = {}) {
    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);

    if (typeof toolName !== 'string' || !Object.hasOwn(TOOL_TO_DOMAIN, toolName)) {
        return fail('unknown_tool', `Unknown proposal tool "${String(toolName ?? '')}".`, ASK_PROPOSAL_TOOL_NAMES);
    }
    if (!isPlainObject(args)) {
        return fail('invalid_args', 'Tool arguments must be an object.');
    }
    if (typeof args.reason !== 'string' || !args.reason.trim()) {
        return fail('invalid_args', 'reason must be a non-empty string.');
    }

    const domain = TOOL_TO_DOMAIN[toolName];
    const handler = DOMAIN_HANDLERS[domain];
    const verdict = await handler.validate(args, { ctx: resolvedCtx, registry: resolvedReg, isPreflight: false });
    if (!verdict.ok) {
        return verdict;
    }

    const proposal = {
        id: nextProposalId(),
        domain,
        toolName,
        reason: args.reason.trim(),
        params: verdict.params,
    };

    const preview = handler.describe(proposal, { ctx: resolvedCtx, registry: resolvedReg });
    if (verdict.stagingPreviewBefore !== undefined) {
        preview.before = verdict.stagingPreviewBefore;
    }
    proposal.preview = preview;

    return { ok: true, proposal };
}

/**
 * Re-validates an already-staged `AskProposal` against current live state before execution.
 * @param {object} proposal
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 */
export async function validateProposalRecord(proposal, { ctx = null, registry = null } = {}) {
    if (!isPlainObject(proposal) || !Object.hasOwn(DOMAIN_HANDLERS, proposal.domain)) {
        return fail('invalid_proposal', 'Proposal object is missing or has an unknown domain.');
    }
    if (!isPlainObject(proposal.params)) {
        return fail('invalid_proposal', 'Proposal params must be an object.');
    }
    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);
    const handler = DOMAIN_HANDLERS[proposal.domain];
    const syntheticArgs = { ...proposal.params };
    if (proposal.domain === 'model_assignment') {
        if (syntheticArgs.has_profile) {
            syntheticArgs.profile_id = syntheticArgs.resolved_profile_id || '';
            syntheticArgs.profile_name = syntheticArgs.profile_label || '';
        }
        if (!syntheticArgs.has_preset) {
            delete syntheticArgs.preset_name;
        }
    }
    return await handler.validate(syntheticArgs, { ctx: resolvedCtx, registry: resolvedReg, isPreflight: true });
}

/**
 * Returns a canonical deduplication key so repeated proposals targeting the same item coalesce to the latest one.
 * @param {object} proposal
 * @returns {string}
 */
export function proposalDedupeKey(proposal) {
    if (!isPlainObject(proposal) || !Object.hasOwn(DOMAIN_HANDLERS, proposal.domain)) {
        return '';
    }
    return DOMAIN_HANDLERS[proposal.domain].dedupeKey(proposal);
}

/**
 * Builds a user-facing approval card preview (`{ title, before, after, note?, reason }`) using live `{ ctx, registry }`.
 * @param {object} proposal
 * @param {{ ctx?: object|null, registry?: object|null }} [options]
 * @returns {{ title: string, before: string, after: string, note?: string, reason: string }}
 */
export function describeProposal(proposal, { ctx = null, registry = null } = {}) {
    const resolvedCtx = resolveCtx(ctx);
    const resolvedReg = resolveRegistry(registry);
    const reason = String(proposal?.reason || '');
    const handler = DOMAIN_HANDLERS[proposal?.domain];
    if (!handler) {
        return {
            title: String(proposal?.preview?.title || proposal?.toolName || ''),
            before: String(proposal?.preview?.before || ''),
            after: String(proposal?.preview?.after || ''),
            ...(proposal?.preview?.note ? { note: String(proposal.preview.note) } : {}),
            reason,
        };
    }
    const desc = handler.describe(proposal, { ctx: resolvedCtx, registry: resolvedReg });
    return {
        title: desc.title,
        before: desc.before,
        after: desc.after,
        ...(desc.note ? { note: desc.note } : {}),
        reason,
    };
}
