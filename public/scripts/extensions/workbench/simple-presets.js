// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// 奶人版工作台 · 开箱预制方案包
// ============================================================================
//
// 每套方案只写「哪个功能切到哪一档」，档位由各扩展在 registerSettings 声明的
// quickTiers 提供（memory-graph / search-tools / stable-diffusion / orchestrator）。
// 本文件不知道任何扩展的内部设置键：读写、识别、自检全部经由声明完成。

import { i18n, i18nFormat } from './i18n.js';
import {
    applyModule,
    checkModules,
    getModule,
    moduleMatches,
    setFunctionCalling,
} from './model/modules.js';
import { defaultRegistry } from './registry.js';

const MEMORY = 'memory-graph';
const SEARCH = 'search-tools';
const IMAGE = 'stable-diffusion';
const ORCH = 'orchestrator';

/** 套用方案时各功能的写入顺序：编排最后，保证它对记忆图的托管关系以编排为准。 */
export const BUNDLE_MODULE_ORDER = Object.freeze([MEMORY, SEARCH, IMAGE, ORCH]);

const OFF = Object.freeze({ tier: 'off' });
const MEMORY_OFF = Object.freeze({ tier: 'off', facets: { filter: 'release' } });

/**
 * 奶人版开箱预制方案（6 套，大白话一眼懂）。
 * - `apply`：每个功能要切到的档位与附加维度（facet）；
 * - `expect`：识别「当前就是这套」的条件（档位 id / 档位数组 / 'on' / facet 条件）；
 * - `fc`：方案要求主对话开启函数调用。
 */
export const SIMPLE_PRESET_BUNDLES = Object.freeze([
    {
        id: 'pure-chat',
        apply: { [MEMORY]: MEMORY_OFF, [SEARCH]: OFF, [IMAGE]: OFF, [ORCH]: OFF },
        expect: { [MEMORY]: 'off', [SEARCH]: 'off', [IMAGE]: 'off', [ORCH]: 'off' },
        title: () => i18n('Pure Chat'),
        desc: () => i18n('Chat only with zero background calls — fastest replies and zero extra token cost.'),
        badge: () => i18n('Zero extra cost'),
        badgeTone: 'neutral',
        tone: 'preset',
        tags: () => [i18n('No background calls'), i18n('Original experience')],
    },
    {
        id: 'long-story-memory',
        apply: { [MEMORY]: { tier: 'balanced', facets: { filter: 'think-only' } }, [SEARCH]: OFF, [IMAGE]: OFF, [ORCH]: OFF },
        expect: {
            [MEMORY]: { tier: 'on', facets: { filter: { not: 'think-and-ui' } } },
            [SEARCH]: 'off',
            [IMAGE]: 'off',
            [ORCH]: 'off',
        },
        title: () => i18n('Long Story Memory'),
        desc: () => i18n('Automatically tracks characters, events, and plot threads so long chats never lose memory.'),
        badge: () => i18n('Recommended'),
        badgeTone: 'ok',
        tone: 'memory',
        tags: () => [i18n('Auto memory'), i18n('Strips thinking')],
    },
    {
        id: 'statusbar-clean-memory',
        apply: { [MEMORY]: { tier: 'fine', facets: { filter: 'think-and-ui' } }, [SEARCH]: OFF, [IMAGE]: OFF, [ORCH]: OFF },
        expect: {
            [MEMORY]: { tier: 'on', facets: { filter: 'think-and-ui' } },
            [SEARCH]: 'off',
            [IMAGE]: 'off',
            [ORCH]: 'off',
        },
        title: () => i18n('Status-Bar Card Setup'),
        desc: () => i18n('Fine memory tracking plus automatic cleanup of status bars, folds, and HTML comments.'),
        badge: () => i18n('Card favorite'),
        badgeTone: 'ok',
        tone: 'memory',
        tags: () => [i18n('Fine memory'), i18n('Filters status bars')],
    },
    {
        id: 'web-research',
        apply: { [MEMORY]: MEMORY_OFF, [SEARCH]: { tier: 'free-auto' }, [IMAGE]: OFF, [ORCH]: OFF },
        expect: { [MEMORY]: 'off', [SEARCH]: ['free-auto', 'pro-key', 'auto-current'], [IMAGE]: 'off', [ORCH]: 'off' },
        fc: true,
        title: () => i18n('Web Research'),
        desc: () => i18n('Looks up real-world facts and news online automatically with zero API key setup.'),
        badge: () => i18n('Light cost'),
        badgeTone: 'ok',
        tone: 'other',
        tags: () => [i18n('Default zero-config engine'), i18n('On-demand search')],
    },
    {
        id: 'illustrated-story',
        apply: { [MEMORY]: { tier: 'balanced', facets: { filter: 'think-only' } }, [SEARCH]: OFF, [IMAGE]: { tier: 'manual-studio' }, [ORCH]: OFF },
        expect: { [MEMORY]: 'on', [SEARCH]: 'off', [IMAGE]: 'on', [ORCH]: 'off' },
        title: () => i18n('Illustrated Story'),
        desc: () => i18n('Pairs auto story memory with on-demand Drawing Studio tools to illustrate key scenes anytime.'),
        badge: () => i18n('Visual immersive'),
        badgeTone: 'ok',
        tone: 'sd',
        tags: () => [i18n('Auto memory'), i18n('On-demand studio')],
    },
    {
        id: 'all-in-director',
        apply: {
            [MEMORY]: { tier: 'managed', facets: { filter: 'release' } },
            [SEARCH]: { tier: 'auto-current' },
            [IMAGE]: OFF,
            [ORCH]: { tier: 'director-memory' },
        },
        expect: {
            [MEMORY]: 'managed',
            [SEARCH]: ['free-auto', 'pro-key', 'auto-current'],
            [IMAGE]: 'off',
            [ORCH]: 'director-memory',
        },
        title: () => i18n('Full Auto Story Boost'),
        desc: () => i18n('Director team plans scenes ahead with Memory Graph and Web Search while preventing duplicate runs.'),
        badge: () => i18n('High boost'),
        badgeTone: 'warn',
        tone: 'orch',
        tags: () => [i18n('Director mode'), i18n('Memory + Search')],
    },
]);

function expectationTier(exp) {
    if (typeof exp === 'string' || Array.isArray(exp)) return exp;
    return exp?.tier;
}

function isOffExpectation(exp) {
    return expectationTier(exp) === 'off';
}

/** 方案会「开启」的功能（档位不是 off）。 */
export function bundleOnModules(bundle) {
    return Object.entries(bundle?.apply || {}).filter(([, spec]) => spec.tier !== 'off').map(([id]) => id);
}

function fcOn(ctx) {
    return Boolean(ctx?.chatCompletionSettings?.function_calling);
}

/** 当前设置是否正好是这套方案。未注册的功能只能对应「关闭」。 */
export function bundleMatches(bundle, ctx, registry = null) {
    for (const [id, exp] of Object.entries(bundle.expect)) {
        const def = getModule(id, registry);
        if (!def) {
            if (!isOffExpectation(exp)) return false;
            continue;
        }
        if (!moduleMatches(def, exp)) return false;
    }
    if (bundle.fc && !fcOn(ctx)) return false;
    return true;
}

/** 查找当前设置匹配的开箱方案 ID（自定义组合返回空字符串）。 */
export function matchSimplePresetBundle(ctx, registry = null) {
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        try {
            if (bundleMatches(bundle, ctx, registry)) return bundle.id;
        } catch { /* ignore faulty declaration */ }
    }
    return '';
}

/** 统一持久化并通知宿主与工作台刷新。 */
export function persistAndNotify(ctx, registry = null) {
    ctx?.saveSettingsDebounced?.();
    try {
        if (ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
            ctx.eventSource.emit?.(ctx.eventTypes.SETTINGS_UPDATED);
        }
    } catch (err) {
        console.warn('[workbench] failed to emit settings update event:', err);
    }
    (registry || defaultRegistry).notify?.();
}

/**
 * 套用指定 ID 的开箱方案，返回方案对象；方案未知或依赖的功能不可用时返回 null。
 * @returns {Promise<object|null>}
 */
export async function applySimplePresetBundle(bundleId, ctx, registry = null) {
    if (!ctx?.extensionSettings || typeof ctx.extensionSettings !== 'object') return null;
    const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === bundleId);
    if (!bundle) return null;
    const health = checkModules(bundleOnModules(bundle), ctx, registry);
    if (Object.values(health).some(h => !h.ok)) return null;
    for (const id of BUNDLE_MODULE_ORDER) {
        const spec = bundle.apply[id];
        if (!spec || !getModule(id, registry)) continue;
        await applyModule(id, { ...spec, ctx }, registry);
    }
    if (bundle.fc) setFunctionCalling(ctx, true);
    persistAndNotify(ctx, registry);
    return bundle;
}

function dimMismatches(bundle, ctx, registry) {
    let diff = 0;
    for (const [id, exp] of Object.entries(bundle.expect)) {
        const def = getModule(id, registry);
        if (!def) {
            if (!isOffExpectation(exp)) diff++;
            continue;
        }
        const tierOnly = typeof exp === 'object' && !Array.isArray(exp) ? { tier: exp.tier } : exp;
        if (!moduleMatches(def, tierOnly)) {
            diff++;
            continue;
        }
        if (typeof exp === 'object' && !Array.isArray(exp) && exp.facets && !moduleMatches(def, exp)) diff++;
    }
    if (bundle.fc && !fcOn(ctx)) diff++;
    return diff;
}

/**
 * 当前设置不完全匹配任何方案时，找出最接近的方案与相差项数。
 * @returns {{ id: string, exact: boolean, changed: number } | null}
 */
export function nearestSimplePresetBundle(ctx, registry = null) {
    if (!ctx?.extensionSettings) return null;
    const exactId = matchSimplePresetBundle(ctx, registry);
    if (exactId) return { id: exactId, exact: true, changed: 0 };
    let best = null;
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        let diff;
        try {
            diff = dimMismatches(bundle, ctx, registry);
        } catch {
            continue;
        }
        if (!best || diff < best.changed) best = { id: bundle.id, exact: false, changed: Math.max(1, diff) };
    }
    return best;
}

/** 「基于「长剧情防遗忘」· 改了 2 项」这类说明；完全匹配某方案时返回空串。 */
export function describeCustomCombo(ctx, registry = null) {
    const near = nearestSimplePresetBundle(ctx, registry);
    if (!near || near.exact) return '';
    const bundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === near.id);
    return bundle ? i18nFormat('Based on "${0}" · ${1} changed', bundle.title(), near.changed) : '';
}

/**
 * 方案自检：每套方案「开启」的功能必须已安装、已启用且自检通过。
 * @returns {{ modules: Record<string, object>, bundles: Record<string, { ok: boolean, missing: string[], disabled?: boolean }> }}
 */
export function checkSimpleSetupHealth(ctx, registry = null) {
    const ids = [...new Set([...BUNDLE_MODULE_ORDER, ...(registry || defaultRegistry).getSettingsDefs({ withQuickTiers: true }).map(d => d.id)])];
    const modules = checkModules(ids, ctx, registry);
    const bundles = {};
    for (const bundle of SIMPLE_PRESET_BUNDLES) {
        const missing = [];
        let disabled = false;
        let absent = false;
        for (const id of bundleOnModules(bundle)) {
            const res = modules[id];
            if (!res) continue;
            if (res.disabled) disabled = true;
            if (res.absent) absent = true;
            missing.push(...(res.missing || []));
            if (res.absent) missing.push(id);
        }
        bundles[bundle.id] = {
            ok: !disabled && !absent && missing.length === 0,
            missing: [...new Set(missing)],
            ...(disabled ? { disabled: true } : {}),
        };
    }
    return { modules, bundles };
}
