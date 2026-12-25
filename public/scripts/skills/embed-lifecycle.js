/**
 * Skill embed lifecycle.
 *
 * Wires `extensions.luker.embedded_skills_source` import/export + scope-skill
 * cleanup to the existing Luker character + preset lifecycle events. Follows
 * the same pattern as the regex extension's embedded-script flow (see
 * public/scripts/extensions/regex/index.js — `checkCharEmbeddedRegexScripts`,
 * `checkPresetEmbeddedRegexScripts`, `purgeEmbeddedRegexScripts`).
 *
 * Hooks installed (idempotent per event bus):
 *
 *   - CHAT_CHANGED → check the active character for embedded skills payload;
 *     if present and not previously seen, surface the import dialog. Default
 *     targetScope is the character's own scope.
 *   - OAI_PRESET_EXPORT_READY → offer to bundle preset-scope skills into
 *     the exported preset body.
 *   - OAI_PRESET_IMPORT_READY → check the freshly-loaded preset body for an
 *     embedded payload; if present, surface the import dialog with preset
 *     scope (keyed by preset name only — preset-scope skills are decoupled
 *     from any specific connection profile).
 *   - CHARACTER_DELETED → cascade-delete every skill in that character's
 *     scope. The character's `avatar` is the characterFile id.
 *   - PRESET_DELETED → cascade-delete every preset-scope skill keyed on the
 *     deleted preset's `name`.
 *   - PRESET_RENAMED → migrate the per-preset prompt flag from old name to new name.
 *
 * Card-bound preset materialization to character scope: if a
 * character card embeds BOTH its own skills payload AND a card-bound preset
 * with its own payload, both go into character scope (they share the
 * character's lifecycle). Implemented in `extractCharacterPayloads`.
 *
 * The "have we already prompted for this asset?" memory uses Luker's
 * `accountStorage` (the same store regex uses for `AlertRegex_*`). Keys:
 *   - `AlertSkills_<avatar>` — character-scope embedded skills prompt
 *   - `AlertSkills_preset_<presetName>` — preset-scope embedded skills prompt
 *
 * The accountStorage flag is removed on delete so a re-imported asset
 * surfaces the dialog again.
 */

import { runEmbedImportFlow, getEmbeddedSkillsSource } from './embed-import-dialog.js';
import { maybeAttachSkillsToPresetExport } from './embed-export-hook.js';

const CHARACTER_PROMPT_KEY = (avatar) => `AlertSkills_${avatar}`;
const PRESET_PROMPT_KEY = (name) => `AlertSkills_preset_${name}`;
const ORCH_PRESET_PROMPT_KEY = (mode, name) => `AlertSkills_orch_preset_${mode}_${name}`;

/**
 * Pluck the embedded_skills_source payloads from a character object:
 *   - The character's own payload at `character.data.extensions.luker.embedded_skills_source`
 *   - Each card-bound chat completion preset's payload at
 *     `character.data.extensions.luker.chat_completion_preset.presets[].preset`
 *     (these materialize to character scope because they share the
 *     character's lifecycle)
 *   - The legacy single-binding `chat_completion_preset.preset` payload
 *   - Hand-authored `bound_preset` / `preset` compatibility fields
 *
 * @param {object} character - characters[chid] entry
 * @returns {Array<object>} payloads to materialize
 */
export function extractCharacterPayloads(character) {
    const out = [];
    const cardData = character?.data;
    const own = getEmbeddedSkillsSource(cardData);
    if (own) out.push(own);
    const luker = cardData?.extensions?.luker;
    const boundPresets = Array.isArray(luker?.chat_completion_preset?.presets)
        ? luker.chat_completion_preset.presets
        : [];
    const candidates = [
        ...boundPresets.map(entry => entry?.preset),
        luker?.chat_completion_preset?.preset,
        luker?.bound_preset,
        luker?.preset,
    ];
    for (const candidate of candidates) {
        const sub = getEmbeddedSkillsSource(candidate);
        if (sub) out.push(sub);
    }
    return out;
}

/**
 * Merge two or more embed payloads into a single payload by concatenating
 * their items. Items keep their original conflict identity (name is unique
 * within a scope after the dedupe inside the SkillRepository).
 *
 * @param {Array<object>} payloads
 * @returns {object|null}
 */
export function mergePayloads(payloads) {
    if (!Array.isArray(payloads) || payloads.length === 0) return null;
    if (payloads.length === 1) return payloads[0];
    const items = [];
    for (const p of payloads) {
        if (Array.isArray(p?.items)) items.push(...p.items);
    }
    return { version: 1, items };
}

/**
 * Per-character-import check, mounted on CHAT_CHANGED. Runs the import
 * dialog if the active character has an embedded skills payload and the
 * user hasn't already responded to it for this avatar.
 *
 * @param {object} opts
 * @param {object} opts.context
 * @param {(s:string)=>string} [opts.t]
 */
export async function checkCharEmbeddedSkills({ context, t = (s) => s } = {}) {
    if (!context?.characters || context.characterId === undefined || context.characterId === null) {
        return;
    }
    const character = context.characters[context.characterId];
    const avatar = character && typeof character.avatar === 'string' ? character.avatar : '';
    if (!avatar) return;

    const payloads = extractCharacterPayloads(character);
    if (payloads.length === 0) return;

    const accountStorage = context.accountStorage || globalThis.accountStorage;
    const promptKey = CHARACTER_PROMPT_KEY(avatar);
    if (accountStorage && accountStorage.getItem && accountStorage.getItem(promptKey)) {
        return;
    }

    const merged = mergePayloads(payloads);
    if (!merged) return;
    const targetScope = { kind: 'character', characterFile: avatar };
    try {
        const result = await runEmbedImportFlow({ context, payload: merged, targetScope, t });
        if (result?.error) {
            // eslint-disable-next-line no-console
            console.error('[skill-embed-lifecycle] character embed import failed:', result.error);
            return;
        }
        if (accountStorage && accountStorage.setItem) {
            accountStorage.setItem(promptKey, 'true');
        }
    } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[skill-embed-lifecycle] character embed import failed:', e);
        globalThis.toastr?.error?.(String(e?.message || e));
    }
}

/**
 * Per-preset-import check, mounted on OAI_PRESET_IMPORT_READY. The event
 * fires synchronously inside `onPresetImportFileChange`, with the parsed
 * preset body in `event.data`. We pull the embedded payload (if any) and
 * surface the dialog with `{kind:'preset', name: presetName}`.
 *
 * @param {object} event - { data: presetBody, presetName: string }
 * @param {object} opts
 * @param {object} opts.context
 * @param {(s:string)=>string} [opts.t]
 */
export async function checkPresetEmbeddedSkills(event, { context, t = (s) => s } = {}) {
    const presetBody = event?.data;
    const presetName = String(event?.presetName || '').trim();
    if (!presetBody || !presetName) return;

    const payload = getEmbeddedSkillsSource(presetBody);
    if (!payload) return;

    const accountStorage = context?.accountStorage || globalThis.accountStorage;
    const promptKey = PRESET_PROMPT_KEY(presetName);
    if (accountStorage && accountStorage.getItem && accountStorage.getItem(promptKey)) {
        return;
    }

    const targetScope = { kind: 'preset', name: presetName };
    try {
        const result = await runEmbedImportFlow({ context, payload, targetScope, t });
        if (result?.error) {
            // eslint-disable-next-line no-console
            console.error('[skill-embed-lifecycle] preset embed import failed:', result.error);
            return;
        }
        if (accountStorage && accountStorage.setItem) {
            accountStorage.setItem(promptKey, 'true');
        }
    } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[skill-embed-lifecycle] preset embed import failed:', e);
        globalThis.toastr?.error?.(String(e?.message || e));
    }
}

/**
 * Character delete handler. Removes character-scope skills + clears the
 * "prompted for this avatar" memory so a re-import surfaces the dialog
 * again.
 *
 * @param {object} event - { id, character }
 * @param {object} opts - { context }
 */
export async function onCharacterDeletedCascade(event, { context } = {}) {
    const avatar = event?.character?.avatar;
    if (!avatar || !context) return;
    const accountStorage = context.accountStorage || globalThis.accountStorage;
    if (accountStorage && accountStorage.removeItem) {
        accountStorage.removeItem(CHARACTER_PROMPT_KEY(avatar));
    }
}

/**
 * Character rename handler. Migrates the per-character prompt flag synchronously
 * without issuing a redundant network scope rename (the server atomic rename
 * already moves character-scope skills and invalidates the skill memory index).
 *
 * @param {string} oldAvatar
 * @param {string} newAvatar
 * @param {{ context?: object }} [opts]
 */
export async function onCharacterRenamedCascade(oldAvatar, newAvatar, { context } = {}) {
    const from = String(oldAvatar || '').trim();
    const to = String(newAvatar || '').trim();
    if (!from || !to || from === to || !context) return;
    const accountStorage = context.accountStorage || globalThis.accountStorage;
    if (accountStorage && accountStorage.getItem && accountStorage.setItem && accountStorage.removeItem) {
        const oldKey = CHARACTER_PROMPT_KEY(from);
        const newKey = CHARACTER_PROMPT_KEY(to);
        const existing = accountStorage.getItem(oldKey);
        if (existing !== null) {
            accountStorage.setItem(newKey, existing);
            accountStorage.removeItem(oldKey);
        }
    }
}

/**
 * Preset delete handler. Clears the "prompted for this preset" memory
 * synchronously without issuing a redundant network skill cascade (the
 * server atomic preset delete already moves or deletes preset-scope skills).
 *
 * @param {object} event - { name } (other fields like apiId are accepted but ignored)
 * @param {object} opts - { context }
 */
export async function onPresetDeletedCascade(event, { context } = {}) {
    if (event?.origin?.kind === 'character') return;
    const name = String(event?.name || '').trim();
    if (!name || !context) return;
    const accountStorage = context.accountStorage || globalThis.accountStorage;
    if (accountStorage && accountStorage.removeItem) {
        accountStorage.removeItem(PRESET_PROMPT_KEY(name));
    }
}

/**
 * Preset rename handler. Migrates the "prompted for this preset" memory
 * synchronously after server-confirmed preset rename without issuing a
 * redundant network scope rename (the server atomic preset rename already
 * moves preset-scope skills and invalidates the skill memory index).
 *
 * @param {object} event - { oldName, newName, origin? }
 * @param {{ context?: object }} [opts]
 */
export async function onPresetRenamedCascade(event, { context } = {}) {
    if (event?.origin?.kind === 'character') return;
    const from = String(event?.oldName || '').trim();
    const to = String(event?.newName || '').trim();
    if (!from || !to || from === to || !context) return;
    const accountStorage = context.accountStorage || globalThis.accountStorage;
    if (accountStorage && accountStorage.getItem && accountStorage.setItem && accountStorage.removeItem) {
        const oldKey = PRESET_PROMPT_KEY(from);
        const newKey = PRESET_PROMPT_KEY(to);
        const existing = accountStorage.getItem(oldKey);
        if (existing !== null) {
            accountStorage.setItem(newKey, existing);
            accountStorage.removeItem(oldKey);
        }
    }
}

/**
 * Cascade-delete orch-preset-scope skills when the corresponding
 * orchestrator preset (mode, name) is removed. Uses the atomic scope-level
 * DELETE endpoint (Task 2's `deleteScope` client method).
 *
 * @param {{mode: string, name: string}} event
 * @param {{context: object}} deps
 */
export async function onOrchPresetDeletedCascade(event, { context } = {}) {
    const mode = String(event?.mode || '').trim();
    const name = String(event?.name || '').trim();
    if (!mode || !name || !context) return;
    const accountStorage = context.accountStorage || globalThis.accountStorage;
    if (accountStorage && accountStorage.removeItem) {
        accountStorage.removeItem(ORCH_PRESET_PROMPT_KEY(mode, name));
    }
    if (!context.skills?.deleteScope) return;
    try {
        await context.skills.deleteScope({ kind: 'orch-preset', mode, name });
    } catch (e) {
        // 404 = scope directory doesn't exist (no skills were ever
        // bound). Any other error logs but doesn't rethrow — cascade
        // is best-effort by design.
        if (e?.status !== 404) {
            // eslint-disable-next-line no-console
            console.warn('[skill-embed-lifecycle] orch-preset cascade-delete failed:', e?.message || e);
        }
    }
}

/**
 * On orch-preset import, look for embedded skills payload and prompt
 * the extract-embed dialog. Prompts once per (mode, name) via
 * accountStorage flag so re-importing the same preset doesn't nag.
 *
 * @param {{data: object, mode: string, name: string}} event
 * @param {{context: object, t?: (s:string)=>string}} deps
 */
export async function checkOrchPresetEmbeddedSkills(event, { context, t = (s) => s } = {}) {
    const data = event?.data;
    const mode = String(event?.mode || '').trim();
    const name = String(event?.name || '').trim();
    if (!data || !mode || !name) return;

    const payload = getEmbeddedSkillsSource(data);
    if (!payload) return;

    const accountStorage = context?.accountStorage || globalThis.accountStorage;
    const promptKey = ORCH_PRESET_PROMPT_KEY(mode, name);
    if (accountStorage && accountStorage.getItem && accountStorage.getItem(promptKey)) {
        return;
    }

    const targetScope = { kind: 'orch-preset', mode, name };
    try {
        const result = await runEmbedImportFlow({ context, payload, targetScope, t });
        if (result?.error) {
            // eslint-disable-next-line no-console
            console.error('[skill-embed-lifecycle] orch-preset embed import failed:', result.error);
            return;
        }
        if (accountStorage && accountStorage.setItem) {
            accountStorage.setItem(promptKey, 'true');
        }
    } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[skill-embed-lifecycle] orch-preset embed import failed:', e);
        globalThis.toastr?.error?.(String(e?.message || e));
    }
}

// Keyed on the event bus, not on the context object: getContext() returns a
// new object per call, while every caller shares the same eventSource.
const registeredEventSources = new WeakSet();

/**
 * Install the embed lifecycle handlers on the supplied context's eventSource.
 * Idempotent per event bus: subsequent calls are no-ops.
 *
 * @param {object} opts
 * @param {object} opts.context - SillyTavern context (eventSource + eventTypes)
 * @param {(s:string)=>string} [opts.t]
 */
export function registerSkillEmbedLifecycle({ context, t = (s) => s } = {}) {
    if (!context || !context.eventSource || !context.eventTypes) return;
    if (registeredEventSources.has(context.eventSource)) return;
    registeredEventSources.add(context.eventSource);

    const ev = context.eventSource;
    const et = context.eventTypes;

    if (et.CHAT_CHANGED) {
        ev.on(et.CHAT_CHANGED, () => {
            void checkCharEmbeddedSkills({ context, t });
        });
    }
    if (et.OAI_PRESET_IMPORT_READY) {
        ev.on(et.OAI_PRESET_IMPORT_READY, (event) => {
            void checkPresetEmbeddedSkills(event, { context, t });
        });
    }
    if (et.OAI_PRESET_EXPORT_READY) {
        // `presetName` is the real slot name, so card-bound selections
        // resolve their own preset scope.
        ev.on(et.OAI_PRESET_EXPORT_READY, async ({ data, presetName } = {}) => {
            try {
                await maybeAttachSkillsToPresetExport({ context, data, presetName, t });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.error('[skill-embed-lifecycle] preset export skills attachment failed:', err);
                if (typeof toastr !== 'undefined') {
                    toastr.error(t('Failed to bundle skills with preset: ${0}').replace('${0}', err?.message || String(err)));
                }
            }
        });
    }
    if (et.CHARACTER_DELETED) {
        ev.on(et.CHARACTER_DELETED, async (event) => {
            try {
                await onCharacterDeletedCascade(event, { context });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn('[skill-embed-lifecycle] CHARACTER_DELETED cascade failed:', err?.message || err);
            }
        });
    }
    if (et.CHARACTER_RENAMED) {
        ev.on(et.CHARACTER_RENAMED, async (oldAvatar, newAvatar) => {
            try {
                await onCharacterRenamedCascade(oldAvatar, newAvatar, { context });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn('[skill-embed-lifecycle] CHARACTER_RENAMED cascade failed:', err?.message || err);
            }
        });
    }
    if (et.PRESET_DELETED) {
        ev.on(et.PRESET_DELETED, async (event) => {
            try {
                await onPresetDeletedCascade(event, { context });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn('[skill-embed-lifecycle] PRESET_DELETED cascade failed:', err?.message || err);
            }
        });
    }
    if (et.PRESET_RENAMED) {
        ev.on(et.PRESET_RENAMED, async (event) => {
            try {
                await onPresetRenamedCascade(event, { context });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn('[skill-embed-lifecycle] PRESET_RENAMED cascade failed:', err?.message || err);
            }
        });
    }
    if (et.ORCH_PRESET_DELETED) {
        ev.on(et.ORCH_PRESET_DELETED, async (event) => {
            try {
                await onOrchPresetDeletedCascade(event, { context });
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn('[skill-embed-lifecycle] ORCH_PRESET_DELETED cascade failed:', err?.message || err);
            }
        });
    }
    if (et.ORCH_PRESET_IMPORT_READY) {
        ev.on(et.ORCH_PRESET_IMPORT_READY, (event) => {
            void checkOrchPresetEmbeddedSkills(event, { context, t });
        });
    }
}
