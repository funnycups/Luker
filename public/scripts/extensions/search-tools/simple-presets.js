// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Search Tools plain-language tiers, declared to the Workbench Simple edition
// through `quickTiers` (see settings-ui.js). Only Search Tools' own settings
// are written here; whether Function Calling must be on is declared through
// `quickTiers.needsFunctionCalling`, and the Workbench takes care of it.

import { getSearchProviderDefinition } from './providers.js';

function normalizeProviderId(raw) {
    return getSearchProviderDefinition(raw)?.id || 'ddg';
}

/** Tiers offered in the Simple edition (plus the hidden "auto-current"). */
export const SEARCH_SIMPLE_PRESETS = Object.freeze([
    {
        id: 'off',
        matches: (s) => !s?.enabled && !s?.preRequestEnabled,
        apply(s) {
            s.enabled = false;
            s.preRequestEnabled = false;
        },
    },
    {
        id: 'free-auto',
        matches: (s) => Boolean(s?.enabled) && !s?.preRequestEnabled && normalizeProviderId(s?.provider) === 'ddg',
        apply(s) {
            s.enabled = true;
            s.preRequestEnabled = false;
            s.provider = 'ddg';
        },
    },
    {
        id: 'pro-key',
        matches: (s) => Boolean(s?.enabled) && !s?.preRequestEnabled && normalizeProviderId(s?.provider) === 'tavily',
        apply(s) {
            s.enabled = true;
            s.preRequestEnabled = false;
            s.provider = 'tavily';
        },
    },
    {
        // 「全自动剧情增强」用：开启按需搜索并沿用当前引擎；引擎为空或 Tavily 缺 Key 时回落免费搜索
        id: 'auto-current',
        matches: (s) => Boolean(s?.enabled) && !s?.preRequestEnabled,
        apply(s, { hasSecret = () => false } = {}) {
            s.enabled = true;
            s.preRequestEnabled = false;
            const cur = String(s.provider || '').trim().toLowerCase();
            if (!cur || (cur === 'tavily' && !hasSecret('api_key_tavily'))) s.provider = 'ddg';
        },
    },
]);

/** 'off' | 'free-auto' | 'pro-key' | 'auto-current' | '' (pre-request or other custom setups). */
export function detectSearchTier(settings) {
    for (const tier of SEARCH_SIMPLE_PRESETS) {
        if (tier.matches(settings || {})) return tier.id;
    }
    return '';
}

/**
 * Applies a tier through the settings store (the store persists, re-syncs the
 * shared lorebook and notifies listeners).
 * @param {string} tierId
 * @param {{ get: (path: string) => any, set: (path: string, value: any) => void }} store
 */
export function applySearchTier(tierId, store) {
    const tier = SEARCH_SIMPLE_PRESETS.find(t => t.id === tierId);
    if (!tier) return false;
    const draft = { enabled: store.get('enabled'), preRequestEnabled: store.get('preRequestEnabled'), provider: store.get('provider') };
    const ctx = globalThis.Luker?.getContext?.();
    tier.apply(draft, { hasSecret: (key) => Boolean(ctx?.secrets?.state?.[key]?.length ?? ctx?.secrets?.state?.[key]) });
    for (const key of ['provider', 'preRequestEnabled', 'enabled']) {
        if (draft[key] !== store.get(key)) store.set(key, draft[key]);
    }
    return true;
}
