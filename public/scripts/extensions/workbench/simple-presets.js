// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Out-of-the-box Simple mode scenario bundles, transactional tier switching,
// setup health checks, and durable cross-reload undo handlers built strictly on
// registered extension `quickTiers` declarations and `model/modules.js`.

import { i18n, i18nFormat } from './i18n.js';
import {
    describeQuickTiers,
    detectFacet,
    detectQuickTier,
    offTierOf,
    resolveText,
} from '../../lens-shared/settings-schema/core.js';
import { defaultRegistry } from './registry.js';
import { readApiState } from './source-luker.js';
import {
    CORE_MODULE_ID,
    applyCapture,
    applyModule,
    captureModules,
    checkModules,
    describeModules,
    diffCaptures,
    getModule,
    listQuickModules,
    moduleAlerts,
    moduleAvailability,
    moduleMatches,
    moduleNeedsFunctionCalling,
    revertChanges,
    setFunctionCalling,
    tierRequirements,
} from './model/modules.js';

export const WORKBENCH_MODULES_UNDO_KIND = 'workbench-modules-v1';
export const DEFAULT_RECOMMENDED_BUNDLE_ID = 'long-story-memory';

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/**
 * Six out-of-the-box scenario setups built exclusively from registered
 * extension quick-tier IDs and facets.
 */
export const SIMPLE_PRESET_BUNDLES = Object.freeze([
    Object.freeze({
        id: 'long-story-memory',
        recommended: true,
        tone: 'memory',
        titleKey: 'Long story memory',
        descriptionKey: 'Balances memory extraction cadence and recent context window so long stories do not drift or forget earlier events.',
        tagKeys: Object.freeze(['Memory Graph · Balanced']),
        modules: Object.freeze({
            'memory-graph': Object.freeze({
                tier: 'balanced',
                facets: Object.freeze({ filter: Object.freeze({ not: 'think-and-ui' }) }),
            }),
            'search-tools': 'off',
            'stable-diffusion': 'off',
            orchestrator: 'off',
        }),
    }),
    Object.freeze({
        id: 'statusbar-clean-memory',
        recommended: false,
        tone: 'memory',
        titleKey: 'Memory + status-bar strip',
        descriptionKey: 'Filters status bars, folds, and HTML blocks before extracting memories so character states stay clean.',
        tagKeys: Object.freeze(['Memory Graph · Balanced', 'Filter status bars']),
        modules: Object.freeze({
            'memory-graph': Object.freeze({
                tier: 'balanced',
                facets: Object.freeze({ filter: 'think-and-ui' }),
            }),
            'search-tools': 'off',
            'stable-diffusion': 'off',
            orchestrator: 'off',
        }),
    }),
    Object.freeze({
        id: 'pure-chat',
        recommended: false,
        tone: 'other',
        titleKey: 'Pure chat',
        descriptionKey: 'Turns off memory extraction, web search, auto illustration, and multi-agent orchestration for lightweight roleplay.',
        tagKeys: Object.freeze(['All helpers off']),
        modules: Object.freeze({
            'memory-graph': 'off',
            'search-tools': 'off',
            'stable-diffusion': 'off',
            orchestrator: 'off',
        }),
    }),
    Object.freeze({
        id: 'web-research',
        recommended: false,
        tone: 'other',
        titleKey: 'Web Research',
        descriptionKey: 'Lets the model look up live web pages with zero-config search and turns on function calling automatically.',
        tagKeys: Object.freeze(['Web Search · Free (no key)']),
        modules: Object.freeze({
            'memory-graph': 'off',
            'search-tools': 'free-auto',
            'stable-diffusion': 'off',
            orchestrator: 'off',
        }),
    }),
    Object.freeze({
        id: 'illustrated-story',
        recommended: false,
        tone: 'sd',
        titleKey: 'Illustrated story',
        descriptionKey: 'Combines balanced long-term memory with automatic scene illustrations for every story beat.',
        tagKeys: Object.freeze(['Memory Graph · Balanced', 'AI Illustration · Auto illustrate']),
        modules: Object.freeze({
            'memory-graph': 'balanced',
            'search-tools': 'off',
            'stable-diffusion': 'auto-illustrate',
            orchestrator: 'off',
        }),
    }),
    Object.freeze({
        id: 'all-in-director',
        recommended: false,
        tone: 'orch',
        titleKey: 'Director orchestration + tools',
        descriptionKey: 'Hands memory management to the Director team alongside free web search and automatic illustrations.',
        tagKeys: Object.freeze(['Orchestration · Director + Memory', 'Memory Graph · Managed', 'Web Search · Free (no key)', 'AI Illustration · Auto illustrate']),
        modules: Object.freeze({
            orchestrator: 'director-memory',
            'memory-graph': 'managed',
            'search-tools': 'free-auto',
            'stable-diffusion': 'auto-illustrate',
        }),
    }),
]);

async function persistSettings(ctx) {
    if (typeof ctx?.saveSettings === 'function') {
        const outcome = await ctx.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
        return outcome;
    }
    ctx?.saveSettingsDebounced?.();
    return undefined;
}

function parseModuleIdFromPath(path) {
    const idx = String(path || '').indexOf(':');
    return idx > 0 ? String(path).slice(0, idx) : '';
}

function restorePriority(moduleId) {
    if (moduleId === 'orchestrator') return 0;
    if (moduleId === 'memory-graph') return 1;
    if (moduleId === CORE_MODULE_ID) return 3;
    return 2;
}

/**
 * Ensures `revertChanges()` applies `orchestrator` restore before
 * `memory-graph` restore regardless of registration order. Because
 * `revertChanges()` iterates its input array in reverse, `memory-graph` entries
 * must precede `orchestrator` entries in the input list.
 */
export function orderedChangesForUndo(changes) {
    const list = Array.isArray(changes) ? changes.slice() : [];
    const rank = (item) => {
        const id = parseModuleIdFromPath(item?.path);
        if (id === 'orchestrator') return 2;
        if (id === 'memory-graph') return 0;
        return 1;
    };
    return list.sort((a, b) => rank(a) - rank(b));
}

async function rollbackCapturedSnapshot(ctx, beforeCapture, captureIds, registry) {
    let changed = [];
    try {
        const liveNow = captureModules(ctx, {
            modules: captureIds,
            registry,
            core: true,
        });
        changed = diffCaptures(beforeCapture, liveNow);
    } catch (err) {
        console.error('[workbench/simple-presets] Failed to diff rollback snapshot:', err);
        changed = Object.entries(beforeCapture || {}).map(([path, state]) => ({
            path,
            before: state,
            after: state,
        }));
    }

    if (changed.length === 0) {
        registry?.notify?.();
        return;
    }

    const byModule = new Map();
    for (const change of changed) {
        const moduleId = parseModuleIdFromPath(change?.path);
        if (!moduleId) continue;
        if (!byModule.has(moduleId)) byModule.set(moduleId, {});
        byModule.get(moduleId)[change.path] = change.before;
    }

    const orderedModules = [...byModule.entries()]
        .sort(([a], [b]) => restorePriority(a) - restorePriority(b));

    for (const [moduleId, entries] of orderedModules) {
        try {
            await applyCapture(ctx, entries, registry);
        } catch (err) {
            console.error(`[workbench/simple-presets] Rollback failed for "${moduleId}":`, err);
        }
    }

    await persistSettings(ctx).catch((err) => {
        console.error('[workbench/simple-presets] Failed to persist rollback state:', err);
    });
    registry?.notify?.();
}

function expectationTier(exp) {
    return isObj(exp) ? exp.tier : exp;
}

function resolveFacetsPatchForApply(def, exp) {
    if (!isObj(exp?.facets)) return null;
    const out = {};
    for (const [facetId, want] of Object.entries(exp.facets)) {
        if (typeof want === 'string') {
            out[facetId] = want;
            continue;
        }
        if (isObj(want) && want.not !== undefined) {
            const current = detectFacet(def, facetId);
            const blocked = Array.isArray(want.not) ? want.not : [want.not];
            if (blocked.includes(current)) {
                const facet = def?.quickTiers?.facets?.find(f => f.id === facetId);
                const fallbackOpt = facet?.options?.find(o => !o.hidden && !blocked.includes(o.id));
                if (fallbackOpt) out[facetId] = fallbackOpt.id;
            }
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}

function formatModuleLabel(id, registry) {
    if (id === CORE_MODULE_ID) return i18n('Function calling');
    const def = getModule(id, registry);
    return def ? resolveText(def.quickTiers?.label || def.title) : id;
}

/**
 * Formats user-facing summary lines for a set of module capture changes.
 * @param {{ path: string, before: object, after: object }[]} changes
 * @param {object|null} [registry]
 * @returns {string[]}
 */
export function formatModuleChangeLines(changes, registry = null) {
    const reg = registry || defaultRegistry;
    const touchedIds = [];
    const seen = new Set();
    for (const change of Array.isArray(changes) ? changes : []) {
        const modId = parseModuleIdFromPath(change?.path);
        if (!modId || seen.has(modId)) continue;
        seen.add(modId);
        touchedIds.push(modId);
    }

    const described = describeModules(reg);
    const lines = [];
    for (const modId of touchedIds) {
        if (modId === CORE_MODULE_ID) {
            const fcChange = changes.find(c => c?.path === `${CORE_MODULE_ID}:function_calling`);
            if (fcChange?.after?.exists) {
                lines.push(i18nFormat('${0}: ${1}', i18n('Function calling'), fcChange.after.value ? i18n('On') : i18n('Off')));
            }
            continue;
        }
        const info = described[modId];
        const title = info?.title || formatModuleLabel(modId, reg);
        const status = info?.statusText || i18n('Updated');
        lines.push(i18nFormat('${0}: ${1}', title, status));
    }
    return lines;
}

/**
 * Returns the ID of the bundle matching current module tiers/facets, or `''`
 * when current settings match none (custom / fine-tuned configuration).
 * @param {object|null} [registry]
 * @param {object|null} [ctx]
 * @returns {string}
 */
export function matchSimplePresetBundle(registry = null, ctx = null) {
    const reg = registry || defaultRegistry;
    const resolvedCtx = ctx || defaultGetContext();
    const activeDefs = listQuickModules(reg).filter(def => moduleAvailability(def.id, resolvedCtx, reg).available);
    if (activeDefs.length === 0) return '';

    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        let allMatched = true;
        for (const [moduleId, expectation] of Object.entries(bundle.modules)) {
            const avail = moduleAvailability(moduleId, resolvedCtx, reg);
            const wantTier = expectationTier(expectation);
            if (!avail.available) {
                if (wantTier === 'off') continue;
                allMatched = false;
                break;
            }
            if (!moduleMatches(avail.def, expectation)) {
                allMatched = false;
                break;
            }
        }
        if (allMatched) return bundle.id;
    }
    return '';
}

function assertBundleCanApply(bundle, ctx, reg) {
    const activeIds = [];
    for (const [moduleId, expectation] of Object.entries(bundle.modules)) {
        const wantTier = expectationTier(expectation);
        const avail = moduleAvailability(moduleId, ctx, reg);
        if (!avail.available) {
            if (wantTier === 'off') {
                continue;
            }
            if (avail.disabled) {
                throw new Error(i18nFormat('Extension "${0}" is disabled', moduleId));
            }
            throw new Error(i18nFormat('Missing: ${0}', moduleId));
        }

        const req = tierRequirements(moduleId, wantTier, ctx, reg);
        if (!req.ok) {
            const missingText = req.missing.map(id => formatModuleLabel(id, reg)).join(', ');
            throw new Error(missingText
                ? i18nFormat('Required feature missing or disabled: ${0}', missingText)
                : i18nFormat('Could not apply "${0}"', i18n(bundle.titleKey)));
        }
        if (wantTier !== offTierOf(avail.def.quickTiers)) {
            activeIds.push(moduleId);
        }
    }

    if (activeIds.length > 0) {
        const health = checkModules(activeIds, ctx, reg);
        for (const id of activeIds) {
            const res = health[id];
            if (!res?.ok) {
                const label = formatModuleLabel(id, reg);
                const detail = res?.missing?.length ? res.missing.join(', ') : label;
                throw new Error(i18nFormat('Could not apply "${0}" (${1})', i18n(bundle.titleKey), detail));
            }
        }
    }
}

/**
 * Applies a scenario bundle transactionally: snapshots affected modules +
 * `function_calling`, applies in dependency-safe order, enables Function
 * Calling when needed, persists via `saveSettings()`, and rolls back on failure.
 */
export async function applySimplePresetBundle(bundleId, ctx = null, registry = null) {
    const resolvedCtx = ctx || defaultGetContext();
    const reg = registry || defaultRegistry;
    const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
    if (!bundle) {
        throw new Error(i18nFormat('Unknown scenario setup: ${0}', String(bundleId || '')));
    }

    assertBundleCanApply(bundle, resolvedCtx, reg);

    const registeredModuleIds = Object.keys(bundle.modules).filter(id => moduleAvailability(id, resolvedCtx, reg).available);
    const orderedApplyIds = [
        ...registeredModuleIds.filter(id => id === 'orchestrator'),
        ...registeredModuleIds.filter(id => id !== 'orchestrator'),
    ];
    const captureIds = [...registeredModuleIds, CORE_MODULE_ID];
    const before = captureModules(resolvedCtx, {
        modules: captureIds,
        registry: reg,
        core: true,
    });

    try {
        const orchExpectation = bundle.modules.orchestrator;
        const orchIsDirectorMemory = expectationTier(orchExpectation) === 'director-memory';

        for (const moduleId of orderedApplyIds) {
            const def = getModule(moduleId, reg);
            if (!def) continue;
            const exp = bundle.modules[moduleId];
            const wantTier = expectationTier(exp);
            const facetsPatch = resolveFacetsPatchForApply(def, exp);

            if (moduleId === 'memory-graph' && orchIsDirectorMemory && wantTier === 'managed') {
                if (detectQuickTier(def) === 'managed') {
                    if (facetsPatch) {
                        const facetOk = await applyModule(moduleId, { facets: facetsPatch, ctx: resolvedCtx }, reg);
                        if (!facetOk) {
                            throw new Error(i18nFormat('Could not change "${0}"', formatModuleLabel(moduleId, reg)));
                        }
                    }
                    continue;
                }
            }

            const ok = await applyModule(moduleId, {
                tier: wantTier,
                facets: facetsPatch,
                ctx: resolvedCtx,
            }, reg);
            if (!ok) {
                throw new Error(i18nFormat('Could not change "${0}"', formatModuleLabel(moduleId, reg)));
            }
        }

        const needsFc = registeredModuleIds.some(id => moduleNeedsFunctionCalling(id, reg));
        if (needsFc) {
            setFunctionCalling(resolvedCtx, true);
        }

        await persistSettings(resolvedCtx);
        reg.notify?.();

        const after = captureModules(resolvedCtx, {
            modules: captureIds,
            registry: reg,
            core: true,
        });
        const changes = diffCaptures(before, after);

        return {
            bundleId: bundle.id,
            bundle,
            changes,
            before,
            after,
            changed: changes.length > 0,
        };
    } catch (err) {
        await rollbackCapturedSnapshot(resolvedCtx, before, captureIds, reg);
        throw err;
    }
}

/**
 * Applies a single feature's quick tier or facet transactionally with automatic
 * bidirectional `orchestrator` <-> `memory-graph` snapshot capture and rollback.
 */
export async function applyQuickModuleChange(moduleId, { tier = undefined, facets = null } = {}, ctx = null, registry = null) {
    const resolvedCtx = ctx || defaultGetContext();
    const reg = registry || defaultRegistry;
    const def = getModule(moduleId, reg);
    if (!def) {
        throw new Error(i18nFormat('Missing: ${0}', String(moduleId || '')));
    }

    if (tier !== undefined) {
        const req = tierRequirements(moduleId, tier, resolvedCtx, reg);
        if (!req.ok) {
            const missingText = req.missing.map(id => formatModuleLabel(id, reg)).join(', ');
            throw new Error(missingText
                ? i18nFormat('Required feature missing or disabled: ${0}', missingText)
                : i18nFormat('Could not change "${0}"', formatModuleLabel(moduleId, reg)));
        }
    }

    const captureSet = new Set([moduleId]);
    if (moduleId === 'orchestrator' || moduleId === 'memory-graph') {
        if (getModule('orchestrator', reg)) captureSet.add('orchestrator');
        if (getModule('memory-graph', reg)) captureSet.add('memory-graph');
    }
    if (tier !== undefined) {
        const tierObj = def.quickTiers?.tiers?.find(t => t.id === tier);
        for (const reqId of Array.isArray(tierObj?.requires) ? tierObj.requires : []) {
            if (getModule(reqId, reg)) captureSet.add(reqId);
        }
    }
    const captureIds = [...captureSet, CORE_MODULE_ID];
    const before = captureModules(resolvedCtx, {
        modules: captureIds,
        registry: reg,
        core: true,
    });

    try {
        const ok = await applyModule(moduleId, { tier, facets, ctx: resolvedCtx }, reg);
        if (!ok) {
            throw new Error(i18nFormat('Could not change "${0}"', formatModuleLabel(moduleId, reg)));
        }
        await persistSettings(resolvedCtx);
        reg.notify?.();

        const after = captureModules(resolvedCtx, {
            modules: captureIds,
            registry: reg,
            core: true,
        });
        const changes = diffCaptures(before, after);
        return {
            ok: true,
            moduleId,
            tier,
            facets,
            changes,
            before,
            after,
            changed: changes.length > 0,
        };
    } catch (err) {
        await rollbackCapturedSnapshot(resolvedCtx, before, captureIds, reg);
        throw err;
    }
}

/**
 * Builds the persistent `workbench-modules-v1` handler registered in `createHistory`.
 */
export function createWorkbenchModulesUndoHandler({
    getContext = defaultGetContext,
    getRegistry = () => defaultRegistry,
    onRestored = null,
} = {}) {
    return async (undoData) => {
        const ctx = getContext?.();
        const reg = getRegistry?.() || defaultRegistry;
        const changes = Array.isArray(undoData?.changes) ? undoData.changes : [];
        if (!changes.length) {
            return { restored: 0, skipped: 0 };
        }
        const ordered = orderedChangesForUndo(changes);
        const res = await revertChanges(ctx, ordered, { force: true, registry: reg });
        await persistSettings(ctx);
        reg?.notify?.();
        await onRestored?.(res, undoData);
        return {
            restored: Number(res?.restored || 0),
            skipped: Array.isArray(res?.skipped) ? res.skipped.length : Number(res?.skipped || 0),
        };
    };
}

/**
 * Evaluates live health of Simple mode configuration: connection readiness,
 * Function Calling requirement, registered module self-checks, and alerts.
 */
export function checkSimpleSetupHealth(ctx = null, registry = null) {
    const resolvedCtx = ctx || defaultGetContext();
    const reg = registry || defaultRegistry;
    const quickDefs = listQuickModules(reg);
    const ids = quickDefs.map(d => d.id);
    const moduleHealth = checkModules(ids, resolvedCtx, reg);
    const apiState = readApiState(resolvedCtx);
    const functionCalling = Boolean(resolvedCtx?.chatCompletionSettings?.function_calling);
    const matchedBundleId = matchSimplePresetBundle(reg, resolvedCtx);

    const issues = [];
    const collectedAlerts = [];

    if (apiState.available) {
        const hasSource = Boolean(String(resolvedCtx?.chatCompletionSettings?.chat_completion_source || '').trim());
        if (!apiState.selectedProfileId && apiState.profiles.length === 0 && !hasSource) {
            issues.push({
                id: 'missing-main-api',
                tone: 'warn',
                title: i18n('Main chat API not configured'),
                detail: i18n('Open API settings to add or choose a model connection'),
                action: 'open-api',
            });
        }
    }

    const usesBackgroundAi = quickDefs.some((def) => {
        if (def.id !== 'memory-graph' && def.id !== 'orchestrator') return false;
        return describeQuickTiers(def).enabled;
    });
    if (apiState.available && usesBackgroundAi && !apiState.auxiliaryProfile) {
        issues.push({
            id: 'missing-auxiliary-model',
            tone: 'info',
            title: i18n('Auxiliary model follows main chat'),
            detail: i18n('Assign a dedicated auxiliary model in API settings if desired'),
            action: 'open-api',
        });
    }

    const needsFc = quickDefs.some(def => moduleNeedsFunctionCalling(def));
    if (needsFc && !functionCalling) {
        issues.push({
            id: 'function-calling-off',
            tone: 'warn',
            title: i18n('Function calling is off — active features need it enabled'),
            detail: i18n('Enable function calling so the model can invoke active tools'),
            action: 'enable-function-calling',
        });
    }

    for (const def of quickDefs) {
        const healthRes = moduleHealth[def.id];
        if (healthRes && !healthRes.ok) {
            const label = resolveText(def.quickTiers?.label || def.title);
            issues.push({
                id: `module-health:${def.id}`,
                moduleId: def.id,
                tone: 'bad',
                title: healthRes.disabled
                    ? i18nFormat('Extension "${0}" is disabled', label)
                    : i18nFormat('Feature check failed: ${0}', label),
                detail: (healthRes.missing || []).join(', '),
                action: 'open-module-settings',
            });
        }
        const alerts = moduleAlerts(def.id, reg);
        for (const alert of alerts) {
            collectedAlerts.push({
                moduleId: def.id,
                moduleTitle: resolveText(def.quickTiers?.label || def.title),
                ...alert,
            });
        }
    }

    return {
        ok: issues.every(issue => issue.tone === 'info'),
        matchedBundleId,
        issues,
        moduleHealth,
        moduleAlerts: collectedAlerts,
        apiState,
        functionCalling,
    };
}
