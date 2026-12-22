// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Suggestions: fixed local rules over a snapshot of core Luker data plus any
// registered SuggestRuleProvider rules. No AI, no network.

import { i18n, i18nFormat } from '../i18n.js';

export function baseRules() {
    return [
        { id: 'preset.dup', tone: 'preset', name: i18n('Duplicate preset entries'), when: i18n('Two enabled entries have the exact same text'), defaultOn: false },
    ];
}

function normalizePromptText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

const CHECKS = {
    'preset.dup'(snap) {
        const prompts = (snap.preset?.prompts || [])
            .filter(p => p.enabled)
            .map(p => ({ ...p, normalized: normalizePromptText(p.text) }))
            .filter(p => p.normalized.length > 0);
        for (let i = 0; i < prompts.length; i++) {
            for (let j = i + 1; j < prompts.length; j++) {
                if (prompts[i].normalized === prompts[j].normalized) {
                    return {
                        text: i18nFormat('Preset entries "${0}" and "${1}" have identical text', prompts[i].name, prompts[j].name),
                        why: i18n('Both are on with identical normalized text, so the model reads it twice.'),
                        source: i18nFormat('Based on preset "${0}"', snap.preset.name),
                        sig: `${prompts[i].id}|${prompts[j].id}`,
                        actions: [{ kind: 'ask', label: i18n('Have the AI look'), question: i18nFormat('Preset entries "${0}" and "${1}" have identical text. Merge them or remove the duplicate entry.', prompts[i].name, prompts[j].name) }],
                    };
                }
            }
        }
        return null;
    },
};

/**
 * Returns core rules merged with rules registered by SuggestRuleProviders.
 * @param {Array<{ id: string, rules?: Array<object> }>} [providers]
 */
export function listRules(providers = []) {
    const out = baseRules();
    const seen = new Set(out.map(r => r.id));
    for (const provider of Array.isArray(providers) ? providers : []) {
        for (const rule of Array.isArray(provider?.rules) ? provider.rules : []) {
            if (!rule?.id || seen.has(rule.id)) continue;
            seen.add(rule.id);
            out.push({
                id: rule.id,
                tone: rule.tone || provider.tone || provider.id || 'other',
                name: rule.name || rule.id,
                when: rule.when || '',
                defaultOn: rule.defaultOn !== false,
                check: typeof rule.check === 'function' ? rule.check : null,
            });
        }
    }
    return out;
}

/**
 * @param {object} snap
 * @param {{ enabled?: Record<string, boolean>, dismissed?: Record<string, string>, providers?: Array<object> }} [prefs]
 * @returns {{ id: string, tone: string, name: string, text: string, why: string, source: string, sig: string, actions: any[] }[]}
 */
export function runRules(snap, { enabled = {}, dismissed = {}, providers = [] } = {}) {
    const out = [];
    const seen = new Set();
    const allRules = listRules(providers);

    for (const rule of allRules) {
        const on = enabled[rule.id] ?? rule.defaultOn ?? true;
        if (!on) continue;
        const checker = typeof rule.check === 'function' ? rule.check : CHECKS[rule.id];
        if (typeof checker !== 'function') continue;
        let found = null;
        try {
            found = checker(snap || {});
        } catch (err) {
            console.warn(`[workbench/suggest] rule "${rule.id}" failed:`, err);
            found = null;
        }
        if (!found) continue;
        if (dismissed[rule.id] && dismissed[rule.id] === found.sig) continue;
        seen.add(rule.id);
        out.push({ id: rule.id, tone: rule.tone, name: rule.name, ...found });
    }

    for (const provider of Array.isArray(providers) ? providers : []) {
        if (typeof provider?.evaluate !== 'function') continue;
        let items = [];
        try {
            items = provider.evaluate(snap || {}, { enabled, dismissed }) || [];
        } catch (err) {
            console.warn(`[workbench/suggest] provider "${provider?.id || 'unknown'}" failed:`, err);
            items = [];
        }
        for (const item of Array.isArray(items) ? items : []) {
            if (!item?.id || seen.has(item.id)) continue;
            const on = enabled[item.id] ?? item.defaultOn ?? true;
            if (!on) continue;
            if (dismissed[item.id] && dismissed[item.id] === item.sig) continue;
            seen.add(item.id);
            out.push(item);
        }
    }

    return out;
}
