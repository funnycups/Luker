// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Workbench's only view of other extensions' settings: the declarations
// they registered with `registerSettings()`. Everything the Simple edition
// does to a feature — switch a tier, show its status, remember it per
// character, undo an Ask change, self-check, back up — goes through the
// declaration (`quickTiers`, `store`, `hooks`). No extension setting key is
// known here.

import {
    applyFacet,
    applyQuickTier,
    describeQuickTiers,
    detectFacet,
    detectQuickTier,
    offTierOf,
    readMaster,
    resolveText,
    writeMaster,
} from '../../../lens-shared/settings-schema/core.js';
import { defaultRegistry } from '../registry.js';

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Pseudo-module for the one core setting the Simple edition touches. */
export const CORE_MODULE_ID = 'core';

function reg(registry) {
    return registry || defaultRegistry;
}

/** Declarations that offer Simple-edition tiers, in display order. */
export function listQuickModules(registry = null) {
    return reg(registry).getSettingsDefs({ withQuickTiers: true });
}

/** One declaration by id (or null). */
export function getModule(id, registry = null) {
    return reg(registry).getSettingsDef(id) || null;
}

function disabledExtensions(ctx) {
    const list = ctx?.extensionSettings?.disabledExtensions;
    return Array.isArray(list) ? list.map(String) : [];
}

/**
 * Whether the extension behind a module id is disabled by the user. An extension
 * the user has just disabled keeps its declaration registered until the page
 * reloads, so Luker's disabled list wins over the registration; a module that is
 * neither registered nor disabled is reported as missing.
 */
export function moduleAvailability(id, ctx, registry = null) {
    const def = getModule(id, registry);
    const disabled = disabledExtensions(ctx).includes(String(def?.extension || id));
    if (def && !disabled) return { available: true, disabled: false, def };
    return { available: false, disabled, def: null };
}

// ---------------------------------------------------------------------------
// Tiers, facets and status
// ---------------------------------------------------------------------------

/** Detected tier of a declaration, or the option of one of its facets. */
export function detectQuickTierOf(def, facetId = '') {
    if (!def) return '';
    return facetId ? detectFacet(def, facetId) : detectQuickTier(def);
}

/**
 * Whether the declarations a tier `requires` are present and healthy.
 * @returns {{ ok: boolean, missing: string[], disabled: boolean }}
 */
export function tierRequirements(id, tierId, ctx, registry = null) {
    const def = getModule(id, registry);
    const tier = def?.quickTiers?.tiers?.find(t => t.id === tierId);
    const ids = [id, ...(Array.isArray(tier?.requires) ? tier.requires : [])];
    if (tierId === offTierOf(def?.quickTiers)) return { ok: Boolean(def), missing: def ? [] : [id], disabled: false };
    const health = checkModules(ids, ctx, registry);
    const missing = [];
    let disabled = false;
    for (const res of Object.values(health)) {
        if (res.disabled) disabled = true;
        missing.push(...(res.missing || []));
    }
    for (const [hid, res] of Object.entries(health)) if (res.absent || res.disabled) missing.push(hid);
    return { ok: !disabled && missing.length === 0, missing: [...new Set(missing)], disabled };
}

/** Detected tier of a module ('' when custom or unknown). */
export function moduleTier(id, registry = null) {
    const def = getModule(id, registry);
    return def ? detectQuickTier(def) : '';
}

/**
 * Status of every quick module, keyed by id.
 * @returns {Record<string, { enabled: boolean, tierId: string, hidden: boolean, statusText: string, title: string }>}
 */
export function describeModules(registry = null) {
    const out = {};
    for (const def of listQuickModules(registry)) {
        const info = describeQuickTiers(def);
        out[def.id] = {
            ...info,
            title: resolveText(def.quickTiers.label || def.title),
            needsFunctionCalling: moduleNeedsFunctionCalling(def),
        };
    }
    return out;
}

/**
 * Whether a module currently satisfies an expectation.
 * Expectation: tier id, array of tier ids, `'on'` (any tier but off and hidden
 * ones, including custom), or `{ tier, facets: { id: optionId | optionId[] | { not } } }`.
 */
export function moduleMatches(def, expectation) {
    if (!def?.quickTiers) return false;
    const exp = typeof expectation === 'object' && !Array.isArray(expectation) ? expectation : { tier: expectation };
    const tierId = detectQuickTier(def);
    const tierOk = tierMatches(def, tierId, exp.tier);
    if (!tierOk) return false;
    for (const [facetId, want] of Object.entries(exp.facets || {})) {
        if (!facetMatches(detectFacet(def, facetId), want)) return false;
    }
    return true;
}

function tierMatches(def, tierId, want) {
    if (want === undefined) return true;
    if (Array.isArray(want)) return want.includes(tierId);
    if (want === 'on') {
        const tier = def.quickTiers.tiers.find(t => t.id === tierId);
        return tierId !== offTierOf(def.quickTiers) && !tier?.hidden;
    }
    return tierId === want;
}

function facetMatches(value, want) {
    if (Array.isArray(want)) return want.includes(value);
    if (isObj(want) && want.not !== undefined) return Array.isArray(want.not) ? !want.not.includes(value) : value !== want.not;
    return value === want;
}

/**
 * Applies a module tier (and optional facets) through the declaration.
 * @returns {Promise<boolean>}
 */
export async function applyModule(id, { tier, facets = null, ctx = null } = {}, registry = null) {
    const def = getModule(id, registry);
    if (!def) return false;
    let ok = true;
    if (tier !== undefined) ok = await applyQuickTier(def, tier);
    for (const [facetId, optionId] of Object.entries(facets || {})) {
        ok = (await applyFacet(def, facetId, optionId)) && ok;
    }
    if (ok && moduleNeedsFunctionCalling(def)) {
        setFunctionCalling(ctx || globalThis.Luker?.getContext?.(), true);
    }
    return ok;
}

/** Whether a module's current settings rely on Function Calling. */
export function moduleNeedsFunctionCalling(defOrId, registry = null) {
    const def = typeof defOrId === 'string' ? getModule(defOrId, registry) : defOrId;
    if (typeof def?.quickTiers?.needsFunctionCalling !== 'function') return false;
    try {
        return Boolean(def.quickTiers.needsFunctionCalling(def.store));
    } catch {
        return false;
    }
}

/** Alerts a module raises (e.g. "Function Calling is off"). */
export function moduleAlerts(id, registry = null) {
    const def = getModule(id, registry);
    if (typeof def?.quickTiers?.alerts !== 'function') return [];
    try {
        const list = def.quickTiers.alerts(def.store);
        return (Array.isArray(list) ? list : []).filter(a => a && a.id).map(a => ({
            id: String(a.id),
            text: resolveText(a.text),
            tone: a.tone === 'bad' ? 'bad' : 'warn',
            action: a.action && typeof a.action.run === 'function'
                ? { label: resolveText(a.action.label), run: a.action.run }
                : null,
        }));
    } catch (err) {
        console.warn(`[workbench] ${id}: quickTiers.alerts failed`, err);
        return [];
    }
}

// ---------------------------------------------------------------------------
// Health self check
// ---------------------------------------------------------------------------

/**
 * Per-module self check: is the extension present and do the settings its
 * tiers rely on still exist?
 * @returns {Record<string, { ok: boolean, missing: string[], disabled?: boolean, absent?: boolean }>}
 */
export function checkModules(ids, ctx, registry = null) {
    const out = {};
    for (const id of ids) {
        const { def, disabled } = moduleAvailability(id, ctx, registry);
        if (!def) {
            out[id] = disabled ? { ok: false, missing: [], disabled: true } : { ok: false, missing: [], absent: true };
            continue;
        }
        let res = { ok: true, missing: [] };
        if (typeof def.quickTiers?.check === 'function') {
            try {
                const raw = def.quickTiers.check(def.store) || {};
                const missing = Array.isArray(raw.missing) ? raw.missing.map(String) : [];
                res = { ok: raw.ok !== false && missing.length === 0, missing };
            } catch (err) {
                res = { ok: false, missing: [String(err?.message || err)] };
            }
        }
        out[id] = res;
    }
    return out;
}

// ---------------------------------------------------------------------------
// Captures: per-character setups and Ask undo
// ---------------------------------------------------------------------------

function captureKey(moduleId, field) {
    return `${moduleId}:${field}`;
}

function parseCaptureKey(key) {
    const idx = String(key).indexOf(':');
    if (idx <= 0) return null;
    return { moduleId: key.slice(0, idx), field: key.slice(idx + 1) };
}

/**
 * Captures the Simple-edition state of the given modules (all quick modules
 * by default) plus the core Function Calling switch.
 * Returns a flat `{ "<module>:<field>": { exists, value } }` record.
 * @param {object} ctx
 * @param {{ modules?: string[] | null, owner?: 'global'|'card', previous?: object|null, registry?: object|null, core?: boolean }} [options]
 */
export function captureModules(ctx, { modules = null, owner = 'global', previous = null, registry = null, core = true } = {}) {
    const out = {};
    const defs = listQuickModules(registry).filter(def => !modules || modules.includes(def.id));
    for (const def of defs) {
        if (typeof def.quickTiers.capture !== 'function') continue;
        const prevFields = {};
        for (const [key, state] of Object.entries(previous || {})) {
            const parsed = parseCaptureKey(key);
            if (parsed?.moduleId === def.id && state?.exists) prevFields[parsed.field] = clone(state.value);
        }
        let fields = {};
        try {
            fields = def.quickTiers.capture(def.store, { owner, previous: prevFields }) || {};
        } catch (err) {
            console.warn(`[workbench] ${def.id}: quickTiers.capture failed`, err);
            continue;
        }
        for (const [field, value] of Object.entries(fields)) {
            if (value === undefined) {
                out[captureKey(def.id, field)] = { exists: false };
                continue;
            }
            const text = JSON.stringify(value ?? null);
            out[captureKey(def.id, field)] = { exists: true, value: JSON.parse(text) };
        }
    }
    if (core && (!modules || modules.includes(CORE_MODULE_ID))) {
        const fc = ctx?.chatCompletionSettings?.function_calling;
        out[captureKey(CORE_MODULE_ID, 'function_calling')] = typeof fc === 'boolean' ? { exists: true, value: fc } : { exists: false };
    }
    return out;
}

/** Whether a stored capture uses the current `<module>:<field>` format. */
export function isModuleCapture(capture) {
    if (!isObj(capture)) return false;
    const keys = Object.keys(capture);
    return keys.length > 0 && keys.every(key => {
        const parsed = parseCaptureKey(key);
        return parsed && /^[a-z0-9][a-z0-9_.-]*$/i.test(parsed.moduleId);
    });
}

export function sameCaptureState(a, b) {
    const ea = Boolean(a?.exists);
    const eb = Boolean(b?.exists);
    if (ea !== eb) return false;
    if (!ea) return true;
    return JSON.stringify(a.value) === JSON.stringify(b.value);
}

/** Only the entries that changed between two captures. */
export function diffCaptures(before, after) {
    const changes = [];
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const path of keys) {
        const b = before?.[path] || { exists: false };
        const a = after?.[path] || { exists: false };
        if (b.skipped || a.skipped) continue;
        if (!sameCaptureState(b, a)) changes.push({ path, before: b, after: a });
    }
    return changes;
}

/**
 * Writes capture entries back through each module's `restore`.
 * @returns {Promise<number>} Number of entries written.
 */
export async function applyCapture(ctx, entries, registry = null) {
    const byModule = new Map();
    for (const [key, state] of Object.entries(entries || {})) {
        if (!state || state.skipped) continue;
        const parsed = parseCaptureKey(key);
        if (!parsed) continue;
        if (!byModule.has(parsed.moduleId)) byModule.set(parsed.moduleId, {});
        byModule.get(parsed.moduleId)[parsed.field] = state.exists ? clone(state.value) : undefined;
    }
    let written = 0;
    for (const [moduleId, patch] of byModule) {
        if (moduleId === CORE_MODULE_ID) {
            if (Object.hasOwn(patch, 'function_calling') && typeof patch.function_calling === 'boolean') {
                setFunctionCalling(ctx, patch.function_calling);
                written++;
            }
            continue;
        }
        const def = getModule(moduleId, registry);
        if (typeof def?.quickTiers?.restore !== 'function') continue;
        await def.quickTiers.restore(def.store, patch);
        written += Object.keys(patch).length;
    }
    return written;
}

/**
 * Writes only the captured entries whose current value differs.
 * @returns {Promise<number>}
 */
export async function applyCaptureIfChanged(ctx, capture, registry = null) {
    const modules = [...new Set(Object.keys(capture || {}).map(k => parseCaptureKey(k)?.moduleId).filter(Boolean))];
    const live = captureModules(ctx, { modules, registry });
    const pending = {};
    for (const [key, state] of Object.entries(capture || {})) {
        if (!state || state.skipped) continue;
        if (!sameCaptureState(live[key], state)) pending[key] = state;
    }
    return Object.keys(pending).length ? applyCapture(ctx, pending, registry) : 0;
}

/**
 * Reverts recorded changes. Unless `force`, an entry changed again after the
 * recorded change is left alone and reported in `skipped`.
 * @returns {Promise<{ restored: number, skipped: string[] }>}
 */
export async function revertChanges(ctx, changes, { force = false, registry = null } = {}) {
    const list = [...(changes || [])].filter(c => c?.path);
    const modules = [...new Set(list.map(c => parseCaptureKey(c.path)?.moduleId).filter(Boolean))];
    const live = captureModules(ctx, { modules, registry });
    const pending = {};
    const skipped = [];
    for (const change of list.reverse()) {
        if (!force && !sameCaptureState(live[change.path], change.after)) {
            skipped.push(change.path);
            continue;
        }
        pending[change.path] = change.before;
    }
    const restored = Object.keys(pending).length ? await applyCapture(ctx, pending, registry) : 0;
    return { restored: Math.min(restored, Object.keys(pending).length), skipped };
}

// ---------------------------------------------------------------------------
// Feature switches ("Enable more features")
// ---------------------------------------------------------------------------

/** Declarations with a master switch, as feature-switch rows. */
export function listFeatureSwitches(registry = null) {
    return reg(registry).getSettingsDefs()
        .filter(def => def.master)
        .map(def => ({
            id: def.id,
            label: resolveText(def.title),
            note: resolveText(def.description),
            tone: def.tone || 'other',
            advanced: def.advanced === true,
            wsId: def.workspace || '',
            enabled: Boolean(readMaster(def)),
            active: isFeatureActive(def),
        }));
}

/**
 * Whether a feature is doing anything at all. Defaults to the master switch; a declaration whose
 * feature can also run with the master off (e.g. Web Search's pre-request agent) declares
 * `hooks.isActive(store)`.
 */
function isFeatureActive(def) {
    if (typeof def.hooks?.isActive === 'function') {
        try {
            return Boolean(def.hooks.isActive(def.store));
        } catch (err) {
            console.warn(`[workbench] ${def.id}: hooks.isActive failed`, err);
        }
    }
    return Boolean(readMaster(def));
}

/** Flips a declaration's master switch. */
export async function toggleFeatureSwitch(id, enabled, registry = null) {
    const def = getModule(id, registry);
    if (!def?.master) return false;
    await writeMaster(def, Boolean(enabled));
    return true;
}

/** Whether any declaration reports an active run-panel producer. */
export function hasRunPanelProducer(registry = null) {
    return reg(registry).getSettingsDefs({ withHook: 'runPanelProducer' }).some((def) => {
        try {
            return Boolean(def.hooks.runPanelProducer(def.store));
        } catch {
            return false;
        }
    });
}

// ---------------------------------------------------------------------------
// Per-feature AI connection / preset slots (API page)
// ---------------------------------------------------------------------------

/**
 * Every AI slot declared by extensions, with current values.
 * @returns {{ id: string, moduleId: string, label: string, tone: string, connection: null | { kind: string, value: string }, preset: null | { value: string } }[]}
 */
export function listAiSlots(registry = null) {
    const out = [];
    for (const def of reg(registry).getSettingsDefs({ withHook: 'aiSlots' })) {
        for (const slot of def.hooks.aiSlots) {
            const read = (key) => {
                try {
                    return String(def.store.get(key) ?? '').trim();
                } catch {
                    return '';
                }
            };
            out.push({
                id: slot.id,
                moduleId: def.id,
                moduleTitle: resolveText(def.quickTiers?.label || def.title),
                label: resolveText(slot.label),
                note: resolveText(slot.note),
                presetDefault: slot.preset?.builtinDefault === 'agent-director' ? 'agent-director' : 'plugin-only',
                tone: def.tone || 'other',
                connection: slot.connection ? { kind: slot.connection.kind || 'chat', value: read(slot.connection.key) } : null,
                preset: slot.preset ? { value: read(slot.preset.key) } : null,
            });
        }
    }
    return out;
}

/** Writes one AI slot value (`part` is `'connection'` or `'preset'`). */
export async function writeAiSlot(slotId, part, value, registry = null) {
    for (const def of reg(registry).getSettingsDefs({ withHook: 'aiSlots' })) {
        const slot = def.hooks.aiSlots.find(s => s.id === slotId);
        if (!slot?.[part]) continue;
        await def.store.set(slot[part].key, String(value || '').trim());
        return true;
    }
    return false;
}

/** Clears every connection slot that points at any deleted profile id or name. */
export async function clearAiSlotsReferencing(profileIdsOrNames, registry = null) {
    const rawList = Array.isArray(profileIdsOrNames) ? profileIdsOrNames : [profileIdsOrNames];
    const needles = new Set(rawList.map(v => String(v || '').trim()).filter(Boolean));
    if (needles.size === 0) return 0;
    let cleared = 0;
    for (const slot of listAiSlots(registry)) {
        const cur = String(slot.connection?.value || '').trim();
        if (cur && needles.has(cur)) {
            await writeAiSlot(slot.id, 'connection', '', registry);
            cleared++;
        }
    }
    return cleared;
}

export async function renameAiSlotsReferencing(oldName, newName, registry = null) {
    const prev = String(oldName || '').trim();
    const next = String(newName || '').trim();
    if (!prev || !next || prev === next) return 0;
    let updated = 0;
    for (const slot of listAiSlots(registry)) {
        const kind = slot.connection?.kind || 'chat';
        if (kind !== 'chat') continue;
        const cur = String(slot.connection?.value || '').trim();
        if (cur === prev) {
            await writeAiSlot(slot.id, 'connection', next, registry);
            updated++;
        }
    }
    return updated;
}

// ---------------------------------------------------------------------------
// Core setting written by the Simple edition
// ---------------------------------------------------------------------------

/** Sets Chat Completion Function Calling and syncs its native checkbox. */
export function setFunctionCalling(ctx, enabled) {
    if (!ctx?.chatCompletionSettings || typeof ctx.chatCompletionSettings !== 'object') return false;
    const next = Boolean(enabled);
    ctx.chatCompletionSettings.function_calling = next;
    if (typeof document !== 'undefined') {
        const box = document.getElementById('openai_function_calling');
        if (box && box.type === 'checkbox' && box.checked !== next) {
            box.checked = next;
            box.dispatchEvent(new Event('input', { bubbles: true }));
            box.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
    return true;
}
