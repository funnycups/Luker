// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Per-mode preset library + active-preset resolver for the orchestrator.
 *
 * Each of the four orchestration modes (spec / agenda / loop / director)
 * owns an independent library of named presets. Two scopes exist:
 *
 *   - global    → extension_settings.orchestrator.presetLibraries.<mode>
 *   - character → character.data.extensions.orchestrator.presetLibraries.<mode>
 *
 * One preset per (mode, scope) is the "active" one; runtime + editor +
 * iter-studio all read through `getActivePreset(...)`. The active id lives
 * in `activePresetIds.<mode>` on the same parent object as the library.
 *
 * Per-mode sanitizers (defaults.js + persistence.js + agenda-profile.js)
 * stay the single source of truth for profile shape — this module wraps
 * them so the library entry is always canonical on read.
 */

import {
    ORCH_EXECUTION_MODE_AGENDA,
    ORCH_EXECUTION_MODE_DIRECTOR,
    ORCH_EXECUTION_MODE_LOOP,
    ORCH_EXECUTION_MODE_SPEC,
    createFactoryPresetForMode,
    flattenLegacyDirectorProfile,
    sanitizeDirectorProfile,
} from './defaults.js';
import { sanitizeAgendaWorkingProfile } from './agenda-profile.js';
import { resolveStoredIdToken, sanitizePresetMap } from './editable-spec.js';
import { sanitizeLoopProfile } from './persistence.js';
import { sanitizeSpec } from './spec-schema.js';
import { createAgendaPlannerDraft } from './editable-spec.js';
import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from '../../lib/state-errors.js';
import { formatValidationTargetHint } from '../../lib/state-errors-format.js';
import { ORCH_PRESET_MODES, makeModeMap } from './preset-modes.js';

const MODULE_NAME = 'orchestrator';
const DEFAULT_PRESET_ID = 'default';
const DEFAULT_PRESET_NAME = 'Default';

const ALL_MODES = ORCH_PRESET_MODES;

function makePresetId() {
    return `preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Callback fired after `migrateLegacyCardOverrideForMode` mutates a
 * card's `data.extensions.orchestrator` blob into the new preset-library
 * shape. main.js wires this to a debounced write through
 * `persistOrchestratorCharacterExtension` so the migrated shape settles
 * to disk instead of being re-derived on every reload.
 *
 * Kept as an opt-in hook (rather than a direct import of the persistence
 * helper) to avoid a `preset-library → editor-persist → preset-library`
 * import cycle. Default no-op so unit tests that exercise the migration
 * in isolation don't need to stub the side effect.
 */
let migrationPersistHook = () => {};
export function setMigrationPersistHook(fn) {
    migrationPersistHook = typeof fn === 'function' ? fn : () => {};
}

/**
 * Seed a scope container with factory preset entries for a mode.
 *
 * `createFactoryPresetForMode(mode)` returns either:
 * - a single payload object (legacy single-entry modes: loop / agenda / spec)
 *   — wrapped into a single entry with id=DEFAULT_PRESET_ID.
 * - an array of `{id, name, ...payload}` entries (director) — each written to
 *   its own library slot.
 *
 * Both shapes route through here. The first entry's id becomes the active
 * preset id, so factory authors order entries by "what should be active by
 * default on a fresh install".
 */
function seedFactoryEntries(c, mode, context = null) {
    const factory = createFactoryPresetForMode(mode);
    const rawEntries = Array.isArray(factory)
        ? factory
        : [{ id: DEFAULT_PRESET_ID, ...factory }];
    for (const entry of rawEntries) {
        const id = entry.id || DEFAULT_PRESET_ID;
        const payload = { ...entry };
        delete payload.id;
        c.libraries[mode][id] = sanitizePresetEntry(mode, payload);
    }
    let activeId = rawEntries[0]?.id || DEFAULT_PRESET_ID;
    // 若调用方（如奶人版预制方案包）已在首次播种前显式指定了有效的出厂预设 ID，优先保留该指定，避免被覆盖
    const presetExistingActiveId = String(c.activeIds[mode] || '').trim();
    if (presetExistingActiveId && c.libraries[mode][presetExistingActiveId]) {
        activeId = presetExistingActiveId;
    } else if (mode === ORCH_EXECUTION_MODE_DIRECTOR && rawEntries.length > 1) {
        // 导演模式首次初始化且传入宿主上下文时，按记忆图开启状态智能选择默认方案：
        // 已开启记忆图 → default-full（记忆图 + 搜索）；未开启记忆图 → default（无记忆图，无搜索）
        const extSettings = context?.extensionSettings;
        if (extSettings && typeof extSettings === 'object') {
            const memoryOn = Boolean(context?.getExtensionApi?.('memory-graph')?.isEnabled?.());
            const preferredId = memoryOn ? 'default-full' : DEFAULT_PRESET_ID;
            if (c.libraries[mode][preferredId]) {
                activeId = preferredId;
            }
        }
    }
    c.activeIds[mode] = activeId;
}

/**
 * 若指定模式的全局预设库中缺少某个出厂预设 ID（如老账号迁移仅保留 default，或被用户删掉 default-full），
 * 仅补种该缺失槽位，绝不覆写用户已有的其他预设或当前活跃选择。
 * @returns {boolean} 目标槽位最终是否存在
 */
export function ensureFactoryPreset(settings, mode, presetId = DEFAULT_PRESET_ID) {
    if (!settings || typeof settings !== 'object') return false;
    const normalizedMode = String(mode || '').trim().toLowerCase();
    if (!ALL_MODES.includes(normalizedMode)) return false;
    const id = String(presetId || DEFAULT_PRESET_ID).trim() || DEFAULT_PRESET_ID;
    if (!settings.presetLibraries || typeof settings.presetLibraries !== 'object') {
        settings.presetLibraries = makeModeMap(() => ({}));
    }
    if (!settings.presetLibraries[normalizedMode] || typeof settings.presetLibraries[normalizedMode] !== 'object') {
        settings.presetLibraries[normalizedMode] = {};
    }
    if (settings.presetLibraries[normalizedMode][id]) return true;
    const factory = createFactoryPresetForMode(normalizedMode);
    const rawEntries = Array.isArray(factory)
        ? factory
        : [{ id: DEFAULT_PRESET_ID, ...factory }];
    const match = rawEntries.find(e => (e?.id || DEFAULT_PRESET_ID) === id);
    if (!match) return false;
    const payload = { ...match };
    delete payload.id;
    settings.presetLibraries[normalizedMode][id] = sanitizePresetEntry(normalizedMode, payload);
    return true;
}

export function sanitizePresetEntry(mode, entry) {
    const raw = entry && typeof entry === 'object' ? entry : {};
    const name = String(raw.name || DEFAULT_PRESET_NAME).trim() || DEFAULT_PRESET_NAME;
    if (mode === ORCH_EXECUTION_MODE_LOOP) {
        return { name, ...sanitizeLoopProfile(raw) };
    }
    if (mode === ORCH_EXECUTION_MODE_DIRECTOR) {
        return { name, ...sanitizeDirectorProfile(raw) };
    }
    if (mode === ORCH_EXECUTION_MODE_AGENDA) {
        return { name, ...sanitizeAgendaWorkingProfile(raw) };
    }
    // spec
    const spec = sanitizeSpec(raw.spec || {});
    const presets = sanitizePresetMap(raw.presets);
    repairLegacySlugPresetRefs(spec, presets);
    return { name, spec, presets };
}

// Exact copy of the v2.8.0 preset-key slug transform:
// `git show v2.8.0:public/scripts/extensions/orchestrator/editable-spec.js`,
// `sanitizeIdentifierToken` (lines 62-68). v2.8.0 applied it to preset map
// keys but kept node `preset` refs raw, so stored profiles can hold a raw
// ref whose content sits under the slugged key.
export function legacySlugPresetKey(value) {
    return String(value || '')
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Re-point spec node `preset` refs that v2.8.0 left dangling. A ref is
 * re-pointed to its legacy slug only when the ref resolves to no key, the slug
 * differs from the ref and is a key, no other missing ref slugs to the same
 * key, and no node references the slug key directly — the last two reject
 * slug keys that v2.8.0 produced by merging several raw keys. Keys are never
 * renamed. String-form nodes count as refs; a ref used by a string-form
 * node is left as is, since its id and preset are the same string.
 */
function repairLegacySlugPresetRefs(spec, presets) {
    const stages = Array.isArray(spec?.stages) ? spec.stages : [];
    if (!presets || typeof presets !== 'object' || stages.length === 0) return;
    const presetIds = Object.keys(presets);
    const hasKey = key => Object.prototype.hasOwnProperty.call(presets, key);
    const refs = new Set();
    const stringNodeRefs = new Set();
    for (const stage of stages) {
        for (const node of Array.isArray(stage?.nodes) ? stage.nodes : []) {
            const ref = typeof node === 'string' ? node : String(node?.preset || '');
            if (!ref) continue;
            refs.add(ref);
            if (typeof node === 'string') stringNodeRefs.add(ref);
        }
    }
    const missingRefsBySlug = new Map();
    for (const ref of refs) {
        if (resolveStoredIdToken(presetIds, ref).status !== 'missing') continue;
        const slug = legacySlugPresetKey(ref);
        if (!slug || slug === ref || !hasKey(slug)) continue;
        if (!missingRefsBySlug.has(slug)) missingRefsBySlug.set(slug, new Set());
        missingRefsBySlug.get(slug).add(ref);
    }
    const repoint = new Map();
    for (const [slug, missingRefs] of missingRefsBySlug) {
        if (missingRefs.size !== 1 || refs.has(slug)) continue;
        const ref = [...missingRefs][0];
        if (stringNodeRefs.has(ref)) continue;
        repoint.set(ref, slug);
    }
    if (repoint.size === 0) return;
    for (const stage of stages) {
        for (const node of Array.isArray(stage?.nodes) ? stage.nodes : []) {
            if (!node || typeof node !== 'object') continue;
            const slug = repoint.get(String(node.preset || ''));
            if (slug) node.preset = slug;
        }
    }
}

function getScopeContainer(settings, scope, { context, avatar } = {}) {
    if (scope === 'global') {
        if (!settings.presetLibraries || typeof settings.presetLibraries !== 'object') {
            settings.presetLibraries = makeModeMap(() => ({}));
        }
        if (!settings.activePresetIds || typeof settings.activePresetIds !== 'object') {
            settings.activePresetIds = makeModeMap(() => '');
        }
        if (initializeAgendaPrompts(settings.presetLibraries, settings.chatOverrides)) migrationPersistHook(context, '', ORCH_EXECUTION_MODE_AGENDA);
        return { libraries: settings.presetLibraries, activeIds: settings.activePresetIds };
    }
    if (scope === 'character') {
        if (!context || !avatar) return null;
        const character = (context.characters || []).find(c => String(c?.avatar || '') === String(avatar));
        if (!character) return null;
        const ext = character.data?.extensions?.[MODULE_NAME];
        if (!ext || typeof ext !== 'object') return null;
        if (!ext.presetLibraries || typeof ext.presetLibraries !== 'object') {
            ext.presetLibraries = makeModeMap(() => ({}));
        }
        if (!ext.activePresetIds || typeof ext.activePresetIds !== 'object') {
            ext.activePresetIds = makeModeMap(() => '');
        }
        if (initializeAgendaPrompts(ext.presetLibraries)) migrationPersistHook(context, avatar, ORCH_EXECUTION_MODE_AGENDA);
        return { libraries: ext.presetLibraries, activeIds: ext.activePresetIds };
    }
    return null;
}

function initializeAgendaPrompts(libraries, chatOverrides = {}) {
    let changed = false;
    const entries = [
        ...Object.values(libraries.agenda || {}),
        ...Object.values(chatOverrides).map(override => override?.agenda).filter(Boolean),
    ];
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || entry.planner?.promptDefaultsInitialized === true) continue;
        entry.planner = createAgendaPlannerDraft(entry.planner || {
            systemPrompt: entry.plannerSystemPrompt,
            userPromptTemplate: entry.plannerPrompt,
            apiPresetName: entry.plannerApiPresetName,
            promptPresetName: entry.plannerPromptPresetName,
        });
        changed = true;
    }
    return changed;
}

export function listPresets(settings, mode, { scope = 'global', context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return [];
    const lib = c.libraries[mode] || {};
    return Object.keys(lib).map(id => ({ id, name: String(lib[id]?.name || '') }));
}

export function getPreset(settings, mode, scope, presetId, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return null;
    const raw = c.libraries[mode]?.[presetId];
    if (!raw) return null;
    return sanitizePresetEntry(mode, raw);
}

export function createPreset(settings, mode, scope, { name, seedFrom } = {}, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return '';
    if (!c.libraries[mode]) c.libraries[mode] = {};
    const id = makePresetId();
    const seed = seedFrom && c.libraries[mode][seedFrom]
        ? structuredClone(c.libraries[mode][seedFrom])
        : {};
    const sanitized = sanitizePresetEntry(mode, { ...seed, name: name || DEFAULT_PRESET_NAME });
    c.libraries[mode][id] = sanitized;
    return id;
}

export function getActivePresetId(settings, mode, { scope = 'global', context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return '';
    return String(c.activeIds[mode] || '');
}

export function setActivePresetId(settings, mode, scope, presetId, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return false;
    if (scope === 'character' && presetId === '') {
        // Single-scope model: an empty card slot means "run the global
        // active preset". The library itself is preserved so the user can
        // switch back without rebuilding it.
        c.activeIds[mode] = '';
        return true;
    }
    if (!presetId || !c.libraries[mode]?.[presetId]) return false;
    c.activeIds[mode] = String(presetId);
    return true;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function migrateLegacyOverrideIntoLibrariesInPlace(ext, mode, { sanitizeMigrated = true } = {}) {
    const override = isPlainObject(ext.override) ? ext.override : null;
    if (!override) return false;

    let legacyPayload = null;
    let legacyEnabled = null;
    if (mode === ORCH_EXECUTION_MODE_SPEC) {
        const hasSpecPayload = isPlainObject(override.spec)
            || isPlainObject(override.presets)
            || isPlainObject(override.presetPatch);
        if (hasSpecPayload) {
            const rawSpec = isPlainObject(override.spec)
                ? (override.spec.mode === ORCH_EXECUTION_MODE_DIRECTOR
                    ? flattenLegacyDirectorProfile(override.spec)
                    : { ...override.spec })
                : {};
            legacyPayload = {
                spec: rawSpec,
                ...(isPlainObject(override.presets) ? { presets: override.presets } : {}),
            };
            legacyEnabled = typeof override.enabled === 'boolean' ? override.enabled : null;
        }
    } else {
        const sub = override[mode];
        if (isPlainObject(sub)) {
            // The agenda/loop/director sub-payload carried its own
            // `enabled` and `updatedAt` fields; strip those, keep the
            // profile body.
            const { enabled, updatedAt: _updatedAt, ...rest } = sub;
            legacyPayload = mode === ORCH_EXECUTION_MODE_DIRECTOR
                ? flattenLegacyDirectorProfile(rest)
                : rest;
            legacyEnabled = typeof enabled === 'boolean' ? enabled : null;
        }
    }
    if (!legacyPayload) return false;

    if (!isPlainObject(ext.presetLibraries)) {
        ext.presetLibraries = makeModeMap(() => ({}));
    }
    if (!isPlainObject(ext.activePresetIds)) {
        ext.activePresetIds = makeModeMap(() => '');
    }
    if (!isPlainObject(ext.presetLibraries[mode])) {
        ext.presetLibraries[mode] = {};
    }
    if (Object.keys(ext.presetLibraries[mode]).length === 0) {
        const entry = { name: DEFAULT_PRESET_NAME, ...legacyPayload };
        ext.presetLibraries[mode][DEFAULT_PRESET_ID] = sanitizeMigrated
            ? sanitizePresetEntry(mode, entry)
            : entry;
        ext.activePresetIds[mode] = DEFAULT_PRESET_ID;
    }
    if (legacyEnabled !== null) {
        if (!isPlainObject(ext.overrideEnabled)) {
            ext.overrideEnabled = {};
        }
        if (typeof ext.overrideEnabled[mode] !== 'boolean') {
            // Only seed the flag when the slot says the override was
            // actually live. A legacy payload with enabled=true can sit
            // on a card whose active slot was explicitly cleared (the
            // single-scope "run global" choice) — re-seeding the flag
            // here would resurrect that cleared slot on the next flag
            // migration.
            if (ext.activePresetIds[mode]) {
                ext.overrideEnabled[mode] = legacyEnabled;
            }
        }
    }
    // Strip the legacy fields we just consumed so the next render does
    // not re-migrate them and the on-card blob settles into the new
    // shape on the next save.
    if (mode === ORCH_EXECUTION_MODE_SPEC) {
        delete override.spec;
        delete override.presets;
        delete override.presetPatch;
        delete override.enabled;
        delete override.updatedAt;
        delete override.name;
        delete override.notes;
    } else {
        delete override[mode];
    }
    return true;
}

function flattenModeLibraryEntriesInPlace(ext, mode) {
    const lib = ext?.presetLibraries?.[mode];
    if (!isPlainObject(lib)) return false;
    let changed = false;
    if (mode === ORCH_EXECUTION_MODE_DIRECTOR) {
        for (const presetId of Object.keys(lib)) {
            const entry = lib[presetId];
            if (isPlainObject(entry) && isPlainObject(entry.director)) {
                lib[presetId] = flattenLegacyDirectorProfile(entry);
                changed = true;
            }
        }
    } else if (mode === ORCH_EXECUTION_MODE_SPEC) {
        for (const presetId of Object.keys(lib)) {
            const entry = lib[presetId];
            if (
                isPlainObject(entry?.spec)
                && entry.spec.mode === ORCH_EXECUTION_MODE_DIRECTOR
                && isPlainObject(entry.spec.director)
            ) {
                lib[presetId] = {
                    ...entry,
                    spec: flattenLegacyDirectorProfile(entry.spec),
                };
                changed = true;
            }
        }
    }
    return changed;
}

/**
 * Unified card-extension migration and normalization:
 *   1. Moves legacy `override.<mode>` payloads into `presetLibraries.<mode>.default`
 *      (or discards stale legacy overrides when `presetLibraries.<mode>` is already
 *      populated) and removes consumed legacy fields from `override`.
 *   2. Flattens legacy wrapped director entries (`presetLibraries.director.<id>.director`,
 *      `override.director.director`, and `spec.mode === 'director'` nested wrappers) into
 *      the canonical flat shape.
 *
 * Shared by runtime lazy migration (`migrateLegacyCardOverrideForMode`) and
 * card-import customTools review (`card-import-custom-tools.js`) so both paths
 * operate on the exact same canonical schema.
 *
 * @param {object} ext — `character.data.extensions.orchestrator` blob.
 * @param {object} [opts]
 * @param {readonly string[]} [opts.modes=ORCH_PRESET_MODES]
 * @param {boolean} [opts.sanitizeMigrated=true]
 * @returns {boolean} true if `ext` was mutated.
 */
export function migrateCardOrchestratorExtensionInPlace(ext, {
    modes = ALL_MODES,
    sanitizeMigrated = true,
} = {}) {
    if (!isPlainObject(ext)) return false;
    let changed = false;
    for (const mode of modes) {
        if (migrateLegacyOverrideIntoLibrariesInPlace(ext, mode, { sanitizeMigrated })) {
            changed = true;
        }
        if (flattenModeLibraryEntriesInPlace(ext, mode)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * Return a normalized clone of `character.data.extensions.orchestrator` without
 * mutating the input or seeding default customTools on clean profiles.
 *
 * @param {object|null|undefined} ext
 * @returns {object|null}
 */
export function normalizeCardOrchestratorExtension(ext) {
    if (!isPlainObject(ext)) return null;
    const cloned = structuredClone(ext);
    migrateCardOrchestratorExtensionInPlace(cloned, {
        modes: ALL_MODES,
        sanitizeMigrated: false,
    });
    return cloned;
}

/**
 * One-shot in-place migration of a card's legacy `override.<mode>` payload
 * and legacy wrapped director entries into the canonical preset-library
 * shape. Runs the first time a card is touched after the upgrade; subsequent
 * reads short-circuit because the library entry is already canonical.
 *
 * Returns true when something was migrated (caller can use that to
 * trigger a debounced save), false otherwise.
 */
function migrateLegacyCardOverrideForMode(context, avatar, mode) {
    if (!context || !avatar) return false;
    const character = (context.characters || []).find(c => String(c?.avatar || '') === String(avatar));
    if (!character) return false;
    const ext = character.data?.extensions?.[MODULE_NAME];
    if (!isPlainObject(ext)) return false;
    return migrateCardOrchestratorExtensionInPlace(ext, {
        modes: [mode],
        sanitizeMigrated: true,
    });
}

/**
 * Convenience wrapper used by callers that want the migration AND its
 * persistence side effect in one call (probe paths in
 * `character-overrides.js`, the seed step in `ensureDefaultSeeded`).
 * Returns the boolean from the underlying migration so callers can fold
 * it into their own control flow if needed.
 *
 * The persist hook is best-effort: a failing hook (e.g. write error)
 * must not tank the read path that is also returning the migrated data
 * to the caller. The caller already has the right shape in memory;
 * persistence is a separate concern.
 */
export function migrateAndPersistLegacyCardOverrideForMode(context, avatar, mode) {
    const migrated = migrateLegacyCardOverrideForMode(context, avatar, mode);
    if (migrated) {
        try {
            migrationPersistHook(context, avatar, mode);
        } catch (err) {
            console.warn('[orchestrator] preset-library: migration persist hook threw:', err);
        }
    }
    return migrated;
}

function ensureDefaultSeeded(settings, mode, scope, { context, avatar } = {}) {
    if (scope === 'character' && context && avatar) {
        migrateAndPersistLegacyCardOverrideForMode(context, avatar, mode);
    }
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return null;
    if (!c.libraries[mode]) c.libraries[mode] = {};
    if (Object.keys(c.libraries[mode]).length === 0) {
        // Character scope: do NOT seed a factory default. Seeding here
        // would (a) create a phantom override for cards that have never
        // been customized — `hasCharacter*PresetLibrary` reads
        // `presetLibraries.<mode>` non-empty and would flip to true after
        // the first popup render — and (b) make "Clear presets from this
        // card" a no-op since the next `loadCharacterEditorState →
        // getActivePreset` would immediately re-seed the just-cleared
        // library. Return null so callers fall back to the global
        // active preset.
        if (scope === 'character') {
            return null;
        }
        seedFactoryEntries(c, mode, context);
    }
    // Single-scope model: an empty active slot is the explicit "run the
    // global active preset" choice — never auto-heal it to the first
    // library key, or the user's selection would silently revert on the
    // next read.
    if (!c.activeIds[mode]) {
        if (scope === 'character') {
            return c;
        }
        c.activeIds[mode] = Object.keys(c.libraries[mode])[0] || '';
    }
    if (!c.libraries[mode][c.activeIds[mode]]) {
        c.activeIds[mode] = Object.keys(c.libraries[mode])[0] || '';
    }
    return c;
}

export function getActivePreset(settings, mode, { scope = 'global', context, avatar } = {}) {
    const c = ensureDefaultSeeded(settings, mode, scope, { context, avatar });
    if (!c) return { ok: true, state: null };
    const id = c.activeIds[mode];
    const raw = c.libraries[mode]?.[id];
    if (!raw) return { ok: true, state: null };
    return { ok: true, state: sanitizePresetEntry(mode, raw) };
}

export function deletePreset(settings, mode, scope, presetId, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return false;
    if (!c.libraries[mode]?.[presetId]) return false;
    const wasActive = c.activeIds[mode] === presetId;
    delete c.libraries[mode][presetId];
    if (Object.keys(c.libraries[mode]).length === 0) {
        if (scope === 'character') {
            // Character scope deletes its last preset → leave the library
            // empty rather than re-seeding a factory default. Seeding here
            // would synthesize a phantom override (the card would read
            // `getRuntimePresetScope(...) === 'character'` again on the next render)
            // and silently undo the user's intent to clear that mode.
            c.activeIds[mode] = '';
        } else {
            // Global scope must always have at least one preset to render
            // an editable workspace → re-seed Default and make it active.
            // For director, this seeds BOTH Full and Minimal (see B4).
            seedFactoryEntries(c, mode, context);
        }
    } else if (wasActive) {
        c.activeIds[mode] = Object.keys(c.libraries[mode])[0];
    }
    return true;
}

export function renamePreset(settings, mode, scope, presetId, { name }, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return false;
    const entry = c.libraries[mode]?.[presetId];
    if (!entry) return false;
    const next = String(name || '').trim();
    if (!next) return false;
    entry.name = next;
    return true;
}

export function duplicatePreset(settings, mode, scope, sourceId, { name }, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) return '';
    const source = c.libraries[mode]?.[sourceId];
    if (!source) return '';
    const id = makePresetId();
    c.libraries[mode][id] = structuredClone(source);
    c.libraries[mode][id].name = String(name || `${source.name} (copy)`).trim() || `${source.name} (copy)`;
    return id;
}

/**
 * Replace the active preset's payload in place. The new payload is run
 * through the mode's sanitizer; `name` is preserved (callers updating
 * the name should use `renamePreset`).
 */
export function writeActivePreset(settings, mode, scope, payload, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_TARGET,
            scope === 'character'
                ? formatValidationTargetHint(`no character override container for avatar=${String(avatar || '').slice(0, 40)}`)
                : formatValidationTargetHint('global preset container unavailable'));
    }
    const id = c.activeIds[mode];
    if (!id) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT, `no active preset id for mode=${mode}`);
    }
    const prev = c.libraries[mode]?.[id];
    if (!prev) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT, `active preset id=${id} missing from library for mode=${mode}`);
    }
    const sanitized = sanitizePresetEntry(mode, { ...payload, name: prev.name });
    c.libraries[mode][id] = sanitized;
    return makeStateOk({ state: sanitized });
}

/**
 * Save a payload into the scope's library matched by `name`. Iter-studio's
 * "save to global" path uses this so a session opened from a character
 * preset named "MyCustom" lands on the global preset also named "MyCustom"
 * instead of blindly overwriting whatever happens to sit in global's active
 * slot (which is almost always 'default'). Behavior:
 *   - Zero name matches → create a new preset entry under that name and
 *     return `{ok:true, state, presetId, created:true}`. The scope's
 *     active preset id is NOT touched — creating a same-named copy of a
 *     character preset is a save destination, not a switch of what the
 *     scope considers active.
 *   - One match → overwrite that preset (preserving `name`) and return
 *     `{ok:true, state, presetId, created:false, ambiguous:false}`.
 *   - Multiple matches → write the first, return
 *     `{ok:true, state, presetId, created:false, ambiguous:true, candidateIds}`
 *     so the caller can surface a "wrote to first match, multiple existed"
 *     warning rather than silently picking one.
 */
export function writePresetByName(settings, mode, scope, name, payload, { context, avatar } = {}) {
    const c = getScopeContainer(settings, scope, { context, avatar });
    if (!c) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_TARGET,
            scope === 'character'
                ? formatValidationTargetHint(`no character override container for avatar=${String(avatar || '').slice(0, 40)}`)
                : formatValidationTargetHint('global preset container unavailable'));
    }
    const trimmedName = String(name || '').trim();
    if (!trimmedName) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_COMMIT, 'preset name is required for by-name write');
    }
    if (!c.libraries[mode]) c.libraries[mode] = {};
    const lib = c.libraries[mode];
    const matches = Object.keys(lib).filter(id => String(lib[id]?.name || '').trim() === trimmedName);

    if (matches.length === 0) {
        const newId = makePresetId();
        const sanitized = sanitizePresetEntry(mode, { ...payload, name: trimmedName });
        lib[newId] = sanitized;
        return { ok: true, state: sanitized, presetId: newId, created: true, ambiguous: false, candidateIds: [newId] };
    }
    const targetId = matches[0];
    const sanitized = sanitizePresetEntry(mode, { ...payload, name: trimmedName });
    lib[targetId] = sanitized;
    return {
        ok: true,
        state: sanitized,
        presetId: targetId,
        created: false,
        ambiguous: matches.length > 1,
        candidateIds: matches,
    };
}

export function allModes() {
    return [...ALL_MODES];
}

/**
 * One-shot, idempotent migration of legacy single-slot global fields into
 * the per-mode preset library shape. Caller is responsible for marking
 * `settings.presetLibrariesMigrationDone = 1` and persisting; this
 * function only mutates the in-memory `settings` object.
 *
 * Algorithm: for each mode, if a legacy field is present → move into
 * `presetLibraries.<mode>.default` (with name 'Default'); delete the
 * legacy field. If no legacy data → seed the factory default. Set
 * `activePresetIds.<mode> = 'default'`.
 *
 * Idempotent: once `default` exists for a mode, subsequent calls leave
 * it unchanged.
 */
export function migrateGlobalLegacyToLibraries(settings) {
    if (!settings || typeof settings !== 'object') return;
    if (!settings.presetLibraries) settings.presetLibraries = makeModeMap(() => ({}));
    if (!settings.activePresetIds) settings.activePresetIds = makeModeMap(() => '');
    for (const mode of ALL_MODES) {
        if (!settings.presetLibraries[mode]) settings.presetLibraries[mode] = {};
        if (settings.presetLibraries[mode][DEFAULT_PRESET_ID]) {
            if (!settings.activePresetIds[mode]) settings.activePresetIds[mode] = DEFAULT_PRESET_ID;
            continue;
        }
        const seed = readLegacyGlobalForMode(settings, mode);
        if (seed) {
            // Legacy data exists → migrate it into the single 'default' slot.
            // For director mode, do NOT auto-append the second factory entry
            // (Minimal). Legacy users keep their familiar single-entry view
            // and can opt into the second factory via Reset Global (B5) or by
            // manually duplicating.
            settings.presetLibraries[mode][DEFAULT_PRESET_ID] = sanitizePresetEntry(mode, {
                name: DEFAULT_PRESET_NAME,
                ...seed,
            });
            settings.activePresetIds[mode] = DEFAULT_PRESET_ID;
        } else {
            // No legacy data → seed factory entries. For director this seeds
            // both Full and Minimal; for other modes a single entry.
            const tempContainer = {
                libraries: settings.presetLibraries,
                activeIds: settings.activePresetIds,
            };
            seedFactoryEntries(tempContainer, mode);
        }
    }
    delete settings.loopProfile;
    delete settings.directorProfile;
    delete settings.orchestrationSpec;
    delete settings.presets;
    delete settings.agendaPlanner;
    delete settings.agendaAgents;
    delete settings.agendaFinalAgentId;
    delete settings.agendaPlannerMaxRounds;
    delete settings.agendaMaxConcurrentAgents;
    delete settings.agendaMaxTotalRuns;
}

function readLegacyGlobalForMode(settings, mode) {
    if (mode === ORCH_EXECUTION_MODE_LOOP) return settings.loopProfile || null;
    if (mode === ORCH_EXECUTION_MODE_DIRECTOR) return settings.directorProfile || null;
    if (mode === ORCH_EXECUTION_MODE_AGENDA) {
        if (!settings.agendaPlanner && !settings.agendaAgents) return null;
        return {
            planner: settings.agendaPlanner,
            agents: settings.agendaAgents,
            finalAgentId: settings.agendaFinalAgentId,
            limits: {
                plannerMaxRounds: settings.agendaPlannerMaxRounds,
                maxConcurrentAgents: settings.agendaMaxConcurrentAgents,
                maxTotalRuns: settings.agendaMaxTotalRuns,
            },
        };
    }
    if (!settings.orchestrationSpec && !settings.presets) return null;
    return { spec: settings.orchestrationSpec, presets: settings.presets };
}
