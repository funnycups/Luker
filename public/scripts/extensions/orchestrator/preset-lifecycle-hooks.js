/**
 * Preset lifecycle hooks for the orchestrator plugin.
 *
 * Small async helpers that bridge orchestrator preset CRUD (in main.js)
 * to two cross-subsystem contracts:
 *   1. `context.skills.{copyScope, renameScope}` for orch-preset-scope
 *      skill directory ops (Task 3 client).
 *   2. `context.eventSource.emit(ORCH_PRESET_*, payload)` for the skills
 *      embed-lifecycle subscriber (Task 7).
 *
 * Called only after the preset mutation is acknowledged. Skill operations
 * are secondary best-effort work: failure does not undo a persisted preset.
 * Failed secondary operations are logged without rolling the preset back.
 * Every helper guards on the target API being present,
 * wraps the call in try/catch, and either swallows expected errors
 * (like 404 = no source skills) or logs unexpected ones. Never throws
 * back to the caller. Rename returns false for a logged secondary failure
 * so a subsequent mutation can retain the last acknowledged skill scope.
 */

import { isAnyBuiltinPresetRefSyntax, isCurrentPresetSentinel } from '../../lib/builtin-presets.js';
import { syncNamedBinding } from '../../lib/binding-lifecycle.js';
import { getExecutionMode } from './character-overrides.js';
import { getDisplayedScope } from './editor-display.js';
import { getCurrentAvatar } from './snapshot-cache.js';
import { getActivePresetId } from './preset-library.js';

const MODULE_NAME = 'orchestrator';

/**
 * Best-effort copy of orch-preset skill directory when a preset is
 * duplicated. Source having no skills (404) is not an error — the new
 * preset just starts with no skills, same as any freshly-created preset.
 *
 * @param {object} context — SillyTavern context
 * @param {object} args
 * @param {'spec'|'agenda'|'loop'|'director'} args.mode
 * @param {string} args.oldName — source preset name
 * @param {string} args.newName — destination preset name
 */
export async function copyOrchPresetSkills(context, { mode, oldName, newName } = {}) {
    if (!context?.skills?.copyScope) return;
    if (!oldName || !newName || oldName === newName) return;
    try {
        await context.skills.copyScope(
            { kind: 'orch-preset', mode, name: oldName },
            { kind: 'orch-preset', mode, name: newName },
        );
    } catch (e) {
        if (e?.status !== 404) {
            console.warn(`[${MODULE_NAME}] duplicate preset skills copy failed:`, e?.message || e);
        }
    }
}

/**
 * Best-effort rename of orch-preset skill directory when a preset is
 * renamed. `newName` for orch-preset kind is the object `{mode, name}`
 * — the server distinguishes by scope kind (Task 3).
 *
 * @param {object} context
 * @param {object} args
 * @param {'spec'|'agenda'|'loop'|'director'} args.mode
 * @param {string} args.oldName
 * @param {string} args.newName
 */
export async function renameOrchPresetSkills(context, { mode, oldName, newName } = {}) {
    if (!context?.skills?.renameScope) return;
    if (!oldName || !newName || oldName === newName) return;
    try {
        await context.skills.renameScope(
            { kind: 'orch-preset', mode, name: oldName },
            { mode, name: newName },
        );
        return true;
    } catch (e) {
        if (e?.status !== 404) {
            console.warn(`[${MODULE_NAME}] rename preset skills scope failed:`, e?.message || e);
            return false;
        }
        return true;
    }
}

/**
 * Emit ORCH_PRESET_DELETED so the skills subsystem can cascade-delete
 * any orch-preset-scope skills bound to (mode, name). Task 7 subscriber
 * is `onOrchPresetDeletedCascade` in `embed-lifecycle.js`.
 *
 * @param {object} context
 * @param {object} args
 * @param {string} args.mode
 * @param {string} args.name
 */
export async function emitOrchPresetDeleted(context, { mode, name } = {}) {
    if (!name) return;
    const eventName = context?.eventTypes?.ORCH_PRESET_DELETED;
    if (!eventName) return;
    try {
        await context.eventSource.emit(eventName, { mode, name });
    } catch (e) {
        console.warn(`[${MODULE_NAME}] ORCH_PRESET_DELETED emit failed:`, e?.message || e);
    }
}

/**
 * Emit ORCH_PRESET_EXPORT_READY before download so the skills subsystem
 * can mutate `payload` in place to attach embedded skill content under
 * `payload.extensions.luker.embedded_skills_source`. The orch payload is
 * self-describing (`mode` + `name` live on the payload itself), so we pass
 * it as a single positional argument. This intentionally differs from
 * OAI_PRESET_EXPORT_READY, whose `{data, presetName}` shape exists because
 * a preset body has no `name` field of its own.
 *
 * @param {object} context
 * @param {object} payload — the outgoing preset JSON payload
 */
export async function emitOrchPresetExportReady(context, payload) {
    if (!payload) return;
    const eventName = context?.eventTypes?.ORCH_PRESET_EXPORT_READY;
    if (!eventName) return;
    try {
        await context.eventSource.emit(eventName, payload);
    } catch (e) {
        console.warn(`[${MODULE_NAME}] ORCH_PRESET_EXPORT_READY emit failed:`, e?.message || e);
    }
}

/**
 * Emit ORCH_PRESET_IMPORT_READY after preset persistence so the skills
 * subsystem can look for `data.extensions.luker.embedded_skills_source`
 * and prompt the extract-embed dialog. Payload shape `{data, mode, name}`
 * mirrors OAI_PRESET_IMPORT_READY's `{data, presetName}` with `mode`
 * extension for orch-preset's (mode, name) key shape.
 *
 * @param {object} context
 * @param {object} args
 * @param {object} args.data — the imported preset body
 * @param {string} args.mode
 * @param {string} args.name — the persisted preset name
 */
export async function emitOrchPresetImportReady(context, { data, mode, name } = {}) {
    if (!data || !mode || !name) return;
    const eventName = context?.eventTypes?.ORCH_PRESET_IMPORT_READY;
    if (!eventName) return;
    try {
        await context.eventSource.emit(eventName, { data, mode, name });
    } catch (e) {
        console.warn(`[${MODULE_NAME}] ORCH_PRESET_IMPORT_READY emit failed:`, e?.message || e);
    }
}

/**
 * Resolve the currently-active orchestrator preset (mode, name) for the
 * user's current UI context. Used by the manage-skills entry point to
 * pre-select the correct orch-preset scope in the skill manager panel.
 *
 * Reads `settings.executionMode` for the active mode, uses
 * `getDisplayedScope` to pick between global-scope and character-scope
 * (matching what the editor currently displays), then reads the raw
 * library entry's name directly (not through `getActivePreset`, which
 * seeds factory defaults on empty libraries and folds empty names to
 * DEFAULT_PRESET_NAME — both would mask "nothing meaningfully active"
 * as if a Default preset were selected). Returns null on any
 * resolution gap (no active id, empty name, no library, missing
 * character extension data for character scope).
 *
 * @param {object} context — SillyTavern context
 * @param {object} settings — extensionSettings.orchestrator
 * @returns {{kind: 'orch-preset', mode: string, name: string} | null}
 */
export function computeActiveOrchPresetScope(context, settings) {
    if (!settings || typeof settings !== 'object') return null;
    const mode = String(getExecutionMode(settings) || '').trim();
    if (!mode) return null;
    const scope = getDisplayedScope(context, settings) || 'global';
    const avatar = String(getCurrentAvatar(context) || '').trim();
    let id;
    try {
        id = String(getActivePresetId(settings, mode, { scope, context, avatar }) || '').trim();
    } catch (_) {
        return null;
    }
    if (!id) return null;
    let library;
    if (scope === 'character') {
        if (!avatar) return null;
        const character = (context?.characters || []).find(
            c => String(c?.avatar || '') === avatar,
        );
        library = character?.data?.extensions?.[MODULE_NAME]?.presetLibraries?.[mode];
    } else {
        library = settings?.presetLibraries?.[mode];
    }
    const name = String(library?.[id]?.name || '').trim();
    if (!name) return null;
    return { kind: 'orch-preset', mode, name };
}

/**
 * Walk a `presetLibraries` container (either global-scope or card-embedded —
 * the shape is identical) and update every matching `field` (`promptPresetName`
 * or `apiPresetName`) to `nextValue`.
 *
 * Fields visited per mode:
 *   loop[id]                       .<field>
 *   agenda[id].planner             .<field>
 *   agenda[id].agents[*]           .<field>
 *   director[id].mainAgent         .<field>
 *   director[id].subAgents[*]      .<field>
 *   spec[id].presets[*]            .<field>
 *
 * @param {object|undefined} presetLibraries
 * @param {'promptPresetName'|'apiPresetName'} field
 * @param {string | string[] | Set<string>} matcher
 * @param {string} nextValue
 * @returns {boolean}
 */
export function syncLibraryFieldReference(presetLibraries, field, matcher, nextValue) {
    if (!presetLibraries || typeof presetLibraries !== 'object' || !field) return false;
    let mutated = false;
    const syncHost = (host) => {
        if (syncNamedBinding(host, field, matcher, nextValue)) {
            mutated = true;
        }
    };

    const loop = presetLibraries.loop;
    if (loop && typeof loop === 'object') {
        for (const entry of Object.values(loop)) syncHost(entry);
    }
    const agenda = presetLibraries.agenda;
    if (agenda && typeof agenda === 'object') {
        for (const entry of Object.values(agenda)) {
            syncHost(entry?.planner);
            const agents = entry?.agents;
            if (agents && typeof agents === 'object') {
                for (const agent of Object.values(agents)) syncHost(agent);
            }
        }
    }
    const director = presetLibraries.director;
    if (director && typeof director === 'object') {
        for (const entry of Object.values(director)) {
            syncHost(entry?.mainAgent);
            const subs = entry?.subAgents;
            if (Array.isArray(subs)) {
                for (const sub of subs) syncHost(sub);
            }
        }
    }
    const spec = presetLibraries.spec;
    if (spec && typeof spec === 'object') {
        for (const entry of Object.values(spec)) {
            const presets = entry?.presets;
            if (presets && typeof presets === 'object') {
                for (const preset of Object.values(presets)) syncHost(preset);
            }
        }
    }
    return mutated;
}

/**
 * Walk a `presetLibraries` container (either global-scope or
 * card-embedded — the shape is identical) and clear every
 * `promptPresetName` field that matches the just-deleted preset name.
 *
 * @param {object|undefined} presetLibraries
 * @param {string} deletedName
 * @returns {boolean}
 */
export function purgePromptPresetNameInLibrary(presetLibraries, deletedName) {
    const targetName = String(deletedName || '');
    if (!presetLibraries || typeof presetLibraries !== 'object' || !targetName) return false;
    if (isAnyBuiltinPresetRefSyntax(targetName) || isCurrentPresetSentinel(targetName)) return false;
    return syncLibraryFieldReference(presetLibraries, 'promptPresetName', targetName, '');
}

/**
 * Sync connection/preset references inside `settings.chatOverrides[*].agenda`.
 *
 * @param {object|undefined} chatOverrides
 * @param {'promptPresetName'|'apiPresetName'} field
 * @param {string | string[] | Set<string>} matcher
 * @param {string} nextValue
 * @returns {boolean}
 */
export function syncChatOverridesFieldReference(chatOverrides, field, matcher, nextValue) {
    if (!chatOverrides || typeof chatOverrides !== 'object' || !field) return false;
    let mutated = false;
    for (const chatEntry of Object.values(chatOverrides)) {
        const agenda = chatEntry?.agenda;
        if (!agenda || typeof agenda !== 'object') continue;
        if (syncNamedBinding(agenda.planner, field, matcher, nextValue)) {
            mutated = true;
        }
        if (agenda.agents && typeof agenda.agents === 'object') {
            for (const agent of Object.values(agenda.agents)) {
                if (syncNamedBinding(agent, field, matcher, nextValue)) {
                    mutated = true;
                }
            }
        }
    }
    return mutated;
}

/**
 * Sync connection/preset references inside an unmigrated character card's
 * legacy `ext.override.{loop,agenda,director,spec}` slots.
 *
 * @param {object|undefined} legacyOverride
 * @param {'promptPresetName'|'apiPresetName'} field
 * @param {string | string[] | Set<string>} matcher
 * @param {string} nextValue
 * @returns {boolean}
 */
export function syncLegacyOverrideFieldReference(legacyOverride, field, matcher, nextValue) {
    if (!legacyOverride || typeof legacyOverride !== 'object' || !field) return false;
    const syntheticLibraries = {};
    for (const mode of ['loop', 'agenda', 'director', 'spec']) {
        if (legacyOverride[mode] && typeof legacyOverride[mode] === 'object') {
            syntheticLibraries[mode] = { legacy: legacyOverride[mode] };
        }
    }
    return syncLibraryFieldReference(syntheticLibraries, field, matcher, nextValue);
}
