// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import {
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    isAnyBuiltinPresetRefSyntax,
    isBuiltinPresetRef,
    isCurrentPresetSentinel,
} from '../../lib/builtin-presets.js';

/**
 * Pure card-first preset-name resolution helper for the orchestrator.
 *
 * Extracted so director-runtime / director-tools / agent-resolution can
 * share one implementation of "look up an explicit preset name against
 * the active card first, then fall back to a settings-configured
 * default". Prior to this module those three sites carried three
 * different copies (director's two copies did a raw string fallback
 * with NO card lookup, silently ignoring embedded presets — the
 * orchestrator's card-first binding rule was violated for director
 * agents).
 *
 * The helper is intentionally kept free of `st-context.js` /
 * `/scripts/character/presets.js` imports so it stays Jest-clean.
 * Consumers inject `resolveByName` (normally
 * `Luker.getContext().character.presets.resolveByName`) and the target
 * `character` themselves; adapter/executor lift pattern per
 * feedback_adapter_executor_lift_pattern.
 *
 * Return shape mirrors `resolveCharacterBoundPresetByName`:
 *   - Built-in ref (`luker:builtin:plugin-only` / `agent-director`)
 *                                              → `{name, preset: null, origin: 'builtin'}`
 *   - Active-main sentinel (`luker:current-preset`)
 *                                              → `{name, preset: null, origin: 'current'}`
 *   - Explicit name found on card              → `{name, preset, origin: 'card'}`
 *   - Explicit name found in local global      → `{name, preset, origin: 'global'}`
 *   - Explicit name missing everywhere         → `{name: explicit, preset: null, origin: null}`
 *     (name preserved for logging / display; `origin: null` marks "unknown"
 *     so downstream classifiers — e.g. the Save-to-Character unembedded-
 *     preset detector — do not misread the reference as a global preset.)
 *   - No explicit, fallback resolves            → same shape, using fallback
 *   - Neither explicit nor fallback given       → `null`
 *
 * @param {object} params
 * @param {string|null|undefined} params.explicitName
 *        Name pulled from the agent's own `apiPresetName` /
 *        `promptPresetName` field. Falsy values are treated as absent.
 * @param {string|null|undefined} params.fallbackName
 *        Name pulled from `settings.llmNodeApiPresetName` /
 *        `settings.llmNodePresetName`. Falsy values are treated as absent.
 * @param {object|null|undefined} params.character
 *        The active character object (proxy-wrapped
 *        `ctx.characters[ctx.characterId]`). When null the card branch is
 *        skipped and only the global branch of `resolveByName` can hit.
 * @param {(character: object, name: string) => ({origin: 'card'|'global', name: string, preset: object}|null)|null|undefined} params.resolveByName
 *        Card-first resolver, normally
 *        `ctx.character.presets.resolveByName`. Injected rather than
 *        imported so the module stays Jest-clean.
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|'builtin'|'current'|null} | null}
 */
export function resolveCardFirstPresetName({
    explicitName,
    fallbackName,
    character,
    resolveByName,
} = {}) {
    const explicit = String(explicitName || '').trim();
    const fallback = String(fallbackName || '').trim();

    const tryLookup = (name) => {
        if (!name) return null;
        if (isCurrentPresetSentinel(name)) {
            return { name: CURRENT_PRESET_SENTINEL, preset: null, origin: 'current' };
        }
        if (isBuiltinPresetRef(name)) {
            return { name, preset: null, origin: 'builtin' };
        }
        if (isAnyBuiltinPresetRefSyntax(name)) {
            return { name, preset: null, origin: null };
        }
        // resolveByName is expected to be card-first-then-global. When it
        // is missing (bootstrap edge / test wiring gap) we cannot look
        // anything up; return `{origin: null}` so callers still get the
        // raw name for logging while explicitly marking it as unresolved.
        if (typeof resolveByName !== 'function' || !character) {
            return { name, preset: null, origin: null };
        }
        const hit = resolveByName(character, name);
        if (hit) {
            return {
                name: hit.name,
                preset: hit.preset ?? null,
                origin: hit.origin === 'card' ? 'card' : 'global',
            };
        }
        return { name, preset: null, origin: null };
    };

    if (explicit) return tryLookup(explicit);
    if (fallback) return tryLookup(fallback);
    return null;
}

/**
 * Return the built-in preset reference matching an orchestration execution mode.
 * @param {string} [mode]
 * @returns {'luker:builtin:agent-director' | 'luker:builtin:plugin-only'}
 */
export function getOrchestratorDefaultBuiltinRef(mode = '') {
    return String(mode || '').trim() === 'director'
        ? BUILTIN_PRESET_REFS.agentDirector
        : BUILTIN_PRESET_REFS.pluginOnly;
}

/**
 * Resolve an orchestration agent's runtime prompt preset with mode-aware built-in fallback.
 * Empty explicit + empty fallback defaults to `luker:builtin:agent-director` in director mode
 * and `luker:builtin:plugin-only` otherwise; `luker:current-preset` maps `name` to `''`.
 *
 * @param {{
 *   explicitName?: string|null,
 *   fallbackName?: string|null,
 *   mode?: string,
 *   character?: object|null,
 *   resolveByName?: Function|null,
 * }} [params]
 * @returns {{name: string, preset: object|null, origin: 'card'|'global'|'builtin'|'current'|null}}
 */
export function resolveModeAwarePromptPreset({
    explicitName,
    fallbackName,
    mode = '',
    character,
    resolveByName,
} = {}) {
    const resolved = resolveCardFirstPresetName({
        explicitName,
        fallbackName,
        character,
        resolveByName,
    });
    if (!resolved) {
        return {
            name: getOrchestratorDefaultBuiltinRef(mode),
            preset: null,
            origin: 'builtin',
        };
    }
    if (resolved.origin === 'current') {
        return {
            name: '',
            preset: null,
            origin: 'current',
        };
    }
    return resolved;
}
