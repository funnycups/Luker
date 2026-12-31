// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Data-layer helpers and orchestration flows for character-card
 * `customTools[]` safety review (both at import/replace time and as a
 * pre-run gate before orchestration executes).
 *
 * `/api/characters/import` writes `character.data.extensions.orchestrator`
 * verbatim, and cards may also arrive silently via API, sync, or another
 * browser tab. Before inspecting or stripping any `customTools[]`, the card's
 * extension blob is normalized through the exact same migration/flattening
 * logic the runtime uses (`migrateCardOrchestratorExtensionInPlace` /
 * `normalizeCardOrchestratorExtension` in `preset-library.js`, which delegates
 * legacy `{ director: { ... } }` unwrapping to `flattenLegacyDirectorProfile`
 * in `director-defaults.js`). Both reviewer and runtime therefore see the
 * exact same canonical schema (`presetLibraries.<mode>.<id>` with `spec`
 * keeping its tools under `.spec.customTools`).
 *
 * Pure logic — no DOM, no eventSource, no Popup import; UI/persistence
 * callbacks are passed in by `main.js` so every branch can be verified in
 * unit tests without fake browser rigs.
 */

import { ORCH_PRESET_MODES } from './preset-modes.js';
import {
    migrateCardOrchestratorExtensionInPlace,
    normalizeCardOrchestratorExtension,
} from './preset-library.js';
import {
    allowCardCustomTools,
    filterApprovedProfileCustomTools,
    getNonDefaultCustomTools,
    isCardCustomToolsAllowed,
    isShippedDefaultCustomTool,
    revokeCardCustomToolsAllowance,
} from './custom-tools-trust.js';

const MODULE_NAME = 'orchestrator';
const ALL_MODES = ORCH_PRESET_MODES;

function isNonNullObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getCanonicalCustomToolsRef(entry, mode) {
    if (!isNonNullObject(entry)) return null;
    // Spec mode wraps everything under .spec — including customTools.
    // Every other mode keeps customTools at the preset entry root.
    if (mode === 'spec') {
        if (!isNonNullObject(entry.spec)) return null;
        return { holder: entry.spec, key: 'customTools' };
    }
    return { holder: entry, key: 'customTools' };
}

function readSanitizedToolList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const entry of raw) {
        if (!isNonNullObject(entry)) continue;
        const name = typeof entry.name === 'string' ? entry.name : '';
        if (!name) continue;
        out.push(entry);
    }
    return out;
}

function collectFromNormalizedExtension(normalizedExt) {
    if (!isNonNullObject(normalizedExt)) return { tools: [], locations: [] };
    const tools = [];
    const locations = [];
    const libraries = isNonNullObject(normalizedExt.presetLibraries) ? normalizedExt.presetLibraries : null;
    if (!libraries) return { tools, locations };

    for (const mode of ALL_MODES) {
        const lib = libraries[mode];
        if (!isNonNullObject(lib)) continue;
        for (const presetId of Object.keys(lib)) {
            const ref = getCanonicalCustomToolsRef(lib[presetId], mode);
            if (!ref) continue;
            const sanitized = readSanitizedToolList(ref.holder[ref.key]);
            if (sanitized.length === 0) continue;
            tools.push(...sanitized);
            locations.push({ mode, presetId });
        }
    }
    return { tools, locations };
}

/**
 * Normalize a card's `data.extensions.orchestrator` blob via the unified
 * migration/flattening pass and collect every `customTools[]` entry from the
 * canonical `presetLibraries.<mode>.<id>` structure without mutating `ext`.
 *
 * @param {object|null|undefined} ext — `character.data.extensions.orchestrator` blob.
 * @returns {{ tools: object[], locations: Array<{ mode: string, presetId: string }> }}
 */
export function collectCustomToolsFromCardExtension(ext) {
    const normalized = normalizeCardOrchestratorExtension(ext);
    if (!normalized) return { tools: [], locations: [] };
    return collectFromNormalizedExtension(normalized);
}

/**
 * Migrate/flatten `ext` in place into the canonical structure and strip
 * non-default `customTools` at every location returned by
 * `collectCustomToolsFromCardExtension` (preserving verbatim shipped default
 * tools). Also marks `seededDefaultCustomTools = true` on each container so
 * mode sanitizers do not re-seed default tools when empty.
 *
 * @param {object} ext — card orchestrator blob to mutate in place.
 * @param {Array<{ mode: string, presetId: string }>} locations
 */
export function stripCustomToolsFromCardExtension(ext, locations) {
    if (!isNonNullObject(ext) || !Array.isArray(locations) || locations.length === 0) return;
    migrateCardOrchestratorExtensionInPlace(ext, {
        modes: ALL_MODES,
        sanitizeMigrated: false,
    });
    for (const loc of locations) {
        if (!isNonNullObject(loc)) continue;
        const mode = typeof loc.mode === 'string' ? loc.mode : '';
        const presetId = typeof loc.presetId === 'string' ? loc.presetId : '';
        if (!mode || !presetId) continue;
        const entry = ext.presetLibraries?.[mode]?.[presetId];
        const ref = getCanonicalCustomToolsRef(entry, mode);
        if (!ref) continue;
        ref.holder[ref.key] = readSanitizedToolList(ref.holder[ref.key]).filter(isShippedDefaultCustomTool);
        ref.holder.seededDefaultCustomTools = true;
    }
}

/**
 * Pure decision step: given a card's orchestrator extension blob and
 * the user's three-way review decision, return the action to take and
 * (for the strip action) the normalized post-strip blob to persist.
 *
 * @param {object|null|undefined} ext
 * @param {'with' | 'without' | 'cancel'} decision
 * @returns {{ action: 'keep' | 'drop' | 'strip', nextExt: object | null }}
 *   - 'keep'  : keep tools as reviewed
 *   - 'drop'  : write null to wipe the orchestrator blob from the card
 *   - 'strip' : write `nextExt` (normalized clone with non-default customTools stripped)
 */
export function planImportedCardCustomToolsReview(ext, decision) {
    if (decision === 'with') return { action: 'keep', nextExt: null };
    if (decision === 'cancel') return { action: 'drop', nextExt: null };
    if (decision !== 'without') {
        throw new Error(`Invalid customTools review decision: ${String(decision)}`);
    }
    const nextExt = normalizeCardOrchestratorExtension(ext);
    if (!nextExt) return { action: 'keep', nextExt: null };
    const { locations } = collectFromNormalizedExtension(nextExt);
    stripCustomToolsFromCardExtension(nextExt, locations);
    return { action: 'strip', nextExt };
}

/**
 * Ensure `context.characters` holds the full (non-shallow) character card
 * for `avatar` before reading `data.extensions.orchestrator`.
 *
 * Under the default `performance.lazyLoadCharacters: true`, `/api/characters/all`
 * returns shallow projections (`character.shallow === true`) that omit
 * `data.extensions.orchestrator`. Hydrates in place through the public
 * `context.unshallowCharacter` / `context.getOneCharacter` API.
 *
 * @param {object|null|undefined} context
 * @param {string} avatar
 * @returns {Promise<{ index: number, character: object | null }>}
 */
export async function ensureCharacterHydratedForCustomToolsReview(context, avatar) {
    const target = String(avatar || '').trim();
    if (!target || !Array.isArray(context?.characters)) {
        return { index: -1, character: null };
    }
    const findIndex = () => context.characters.findIndex(c => String(c?.avatar || '') === target);
    let index = findIndex();
    if (index < 0) {
        return { index: -1, character: null };
    }
    let character = context.characters[index];
    const needsHydration = Boolean(
        character?.shallow === true
        || !isNonNullObject(character?.data?.extensions),
    );
    if (needsHydration) {
        if (character?.shallow === true && typeof context.unshallowCharacter === 'function') {
            await context.unshallowCharacter(index);
        } else if (typeof context.getOneCharacter === 'function') {
            const ok = await context.getOneCharacter(target, { preserveChat: true });
            if (ok === false) {
                throw new Error(`Failed to load full character card "${target}" for customTools review.`);
            }
        } else if (typeof context.unshallowCharacter === 'function') {
            await context.unshallowCharacter(index);
        } else {
            throw new Error(`Cannot hydrate shallow character card "${target}": context lacks unshallowCharacter and getOneCharacter.`);
        }
        index = findIndex();
        character = index >= 0 ? context.characters[index] : null;
        if (character?.shallow === true) {
            throw new Error(`Character card "${target}" remained shallow after hydration.`);
        }
    }
    return { index, character };
}

/**
 * End-to-end import/replace review flow:
 *   1. Hydrate shallow character card via public context API.
 *   2. Normalize legacy `override.<mode>` and wrapped `director.director` shapes.
 *   3. Collect non-default `customTools[]` entries and prompt user when needed.
 *   4. Persist normalized/stripped/dropped extension and update `allowedCardCustomTools`.
 *
 * @param {object} opts
 * @param {object} opts.context
 * @param {object|null|undefined} opts.settings
 * @param {string} opts.avatar
 * @param {object|null} [opts.previousExt=null]
 * @param {(tools: object[]) => Promise<'with'|'without'|'cancel'>} opts.reviewTools
 * @param {(context: object, index: number, value: object|null) => Promise<boolean>} opts.persistExtension
 * @param {() => void} [opts.onSettingsChanged]
 * @returns {Promise<{ status: string, tools?: object[], migrated?: boolean, nextExt?: object|null }>}
 */
export async function reviewImportedCardCustomToolsFlow({
    context,
    settings,
    avatar,
    previousExt = null,
    reviewTools,
    persistExtension,
    onSettingsChanged = null,
}) {
    const target = String(avatar || '').trim();
    if (!target) return { status: 'no_target' };

    const { index, character } = await ensureCharacterHydratedForCustomToolsReview(context, target);
    if (index < 0 || !character) return { status: 'not_found' };

    const rawExt = character.data?.extensions?.[MODULE_NAME];
    if (!isNonNullObject(rawExt)) {
        if (revokeCardCustomToolsAllowance(settings, target)) {
            onSettingsChanged?.();
        }
        return { status: 'no_extension' };
    }

    const normalizedExt = structuredClone(rawExt);
    const migrated = migrateCardOrchestratorExtensionInPlace(normalizedExt, {
        modes: ALL_MODES,
        sanitizeMigrated: false,
    });
    const { tools } = collectFromNormalizedExtension(normalizedExt);
    const nonDefaultTools = getNonDefaultCustomTools(tools);

    if (nonDefaultTools.length === 0) {
        if (migrated && typeof persistExtension === 'function') {
            await persistExtension(context, index, normalizedExt);
        }
        if (revokeCardCustomToolsAllowance(settings, target)) {
            onSettingsChanged?.();
        }
        return { status: 'no_tools', migrated };
    }

    if (isNonNullObject(previousExt)) {
        const previousNonDefault = getNonDefaultCustomTools(collectCustomToolsFromCardExtension(previousExt).tools);
        const sameTools = JSON.stringify(nonDefaultTools) === JSON.stringify(previousNonDefault);
        if (sameTools && isCardCustomToolsAllowed(settings, target)) {
            if (migrated && typeof persistExtension === 'function') {
                await persistExtension(context, index, normalizedExt);
            }
            return { status: 'unchanged_approved', tools: nonDefaultTools, migrated };
        }
    }

    const decision = await reviewTools(nonDefaultTools);
    const plan = planImportedCardCustomToolsReview(normalizedExt, decision);

    if (plan.action === 'keep') {
        if (migrated && typeof persistExtension === 'function') {
            await persistExtension(context, index, normalizedExt);
        }
        if (allowCardCustomTools(settings, target)) {
            onSettingsChanged?.();
        }
        return { status: 'approved', tools: nonDefaultTools, migrated };
    }

    if (plan.action === 'drop') {
        await persistExtension(context, index, null);
        if (revokeCardCustomToolsAllowance(settings, target)) {
            onSettingsChanged?.();
        }
        return { status: 'dropped', tools: nonDefaultTools, migrated };
    }

    await persistExtension(context, index, plan.nextExt);
    if (revokeCardCustomToolsAllowance(settings, target)) {
        onSettingsChanged?.();
    }
    return { status: 'stripped', tools: nonDefaultTools, migrated, nextExt: plan.nextExt };
}

/**
 * Pre-run safety gate for character-card profiles. Catches cards that arrived
 * without passing through the UI import listener (direct API import, sync,
 * or another browser tab) and prevents unapproved non-default Layer-3
 * JavaScript from executing silently.
 *
 *   - 'allow' : add `avatar` to `allowedCardCustomTools` and run with tools
 *   - 'skip'  : filter out non-default tools in memory for this run only
 *               (preserving shipped default tools, never modifying card data on disk)
 *   - error   : fail closed (skip non-default tools for this run only)
 *
 * @param {object} opts
 * @param {object|null|undefined} opts.settings
 * @param {object|null|undefined} opts.profile
 * @param {(tools: object[]) => Promise<'allow'|'skip'>} opts.reviewTools
 * @param {() => void} [opts.onSettingsChanged]
 * @param {(unapprovedTools: object[]) => void} [opts.onSkippedUnapproved]
 * @returns {Promise<{ profile: object|null|undefined, decision: string, unapprovedTools: object[] }>}
 */
export async function enforceCardCustomToolsGateBeforeRun({
    settings,
    profile,
    reviewTools,
    onSettingsChanged = null,
    onSkippedUnapproved = null,
}) {
    if (!isNonNullObject(profile) || profile.source !== 'character') {
        return { profile, decision: 'not_applicable', unapprovedTools: [] };
    }
    const avatar = String(profile.key || '').trim();
    const { profile: approvedOnlyProfile, unapprovedTools } = filterApprovedProfileCustomTools(profile, settings);
    if (unapprovedTools.length === 0) {
        return { profile, decision: 'already_approved', unapprovedTools: [] };
    }

    let decision;
    try {
        decision = await reviewTools(unapprovedTools);
    } catch (err) {
        console.error(`[${MODULE_NAME}] pre-run customTools review failed for "${avatar}":`, err);
        onSkippedUnapproved?.(unapprovedTools);
        return { profile: approvedOnlyProfile, decision: 'skipped_error', unapprovedTools };
    }

    if (decision === 'allow') {
        if (allowCardCustomTools(settings, avatar)) {
            onSettingsChanged?.();
        }
        return { profile, decision: 'allow', unapprovedTools };
    }

    if (decision === 'skip') {
        onSkippedUnapproved?.(unapprovedTools);
        return { profile: approvedOnlyProfile, decision: 'skip', unapprovedTools };
    }

    throw new Error(`Invalid pre-run customTools review decision: ${String(decision)}`);
}
