// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lightweight Workbench settings, history storage, and AI binding lifecycle
// helpers safe to import at extension boot without pulling in the full
// Workbench source/agent graph.

import { subscribeBindingLifecycle, syncNamedBinding } from '../../../lib/binding-lifecycle.js';
import { accountLocalStorage } from '../../../lens-shared/current-account.js';
import { migrateLegacyPluginIterationAi } from '../../../lens-shared/model/workbench-ai-migration.js';
import { defaultRegistry, resolveUiMode } from '../registry.js';
import { sanitizeCustomTools, seedDefaultCustomToolsIfNeeded } from './custom-tools.js';

const SETTINGS_KEY = 'workbench';
const LEGACY_SETTINGS_KEY = 'luker_workbench';
const ENTRY_MODES = new Set(['topbar', 'pill', 'menu']);

const getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

export const DEFAULT_WORKBENCH_SKILLS = Object.freeze({
    visible: Object.freeze(['*']),
    deny: Object.freeze([]),
});

/**
 * Normalizes a `workbench.skills` config into `{ visible: string[], deny: string[] }`.
 * When `raw` is unset, defaults to `{ visible: ['*'], deny: [] }`.
 * Explicit empty arrays (e.g. `{ visible: [], deny: [] }`) are preserved faithfully.
 *
 * @param {object | null | undefined} raw
 * @returns {{ visible: string[], deny: string[] }}
 */
export function normalizeWorkbenchSkillsConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { visible: ['*'], deny: [] };
    }
    const cleanList = (arr) => {
        const seen = new Set();
        const out = [];
        for (const item of arr) {
            const name = String(item ?? '').trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            out.push(name);
        }
        return out;
    };
    return {
        visible: Array.isArray(raw.visible) ? cleanList(raw.visible) : ['*'],
        deny: Array.isArray(raw.deny) ? cleanList(raw.deny) : [],
    };
}

/** Where change history is kept: this browser, per signed-in account. */
export const historyStorage = () => accountLocalStorage();

export const DEFAULT_SETTINGS = {
    uiMode: 'advanced',
    entryMode: 'topbar',
    ai: {
        default: { connection: '', preset: '' },
        ask: { connection: '', preset: '' },
    },
    rules: {},
    dismissed: {},
    ask: {
        systemPrompt: '',
    },
    skills: {
        visible: ['*'],
        deny: [],
    },
    customTools: [],
    seededDefaultCustomTools: false,
    hotkey: 'alt+w',
    defaultSize: 'small',
    backgroundSystemNotification: true,
};

const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

function merge(base, extra) {
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return clone(base);
    const out = clone(base);
    for (const [k, v] of Object.entries(extra)) {
        out[k] = base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
    }
    return out;
}

function normalizeEntryModeFromRaw(raw) {
    if (ENTRY_MODES.has(raw?.entryMode)) return raw.entryMode;
    if (raw?.pill === true) return 'pill';
    if (raw && raw.pill === false) return 'menu';
    return 'topbar';
}

export function readSettings(ctx = getContext()) {
    const ext = ctx?.extensionSettings || {};
    let shouldSave = false;
    if (ctx?.extensionSettings) {
        const { mutated } = migrateLegacyPluginIterationAi(ctx.extensionSettings);
        if (mutated) shouldSave = true;
    }
    const hasLegacyKey = Boolean(ctx?.extensionSettings && Object.hasOwn(ext, LEGACY_SETTINGS_KEY));
    const raw = ext[SETTINGS_KEY] ?? ext[LEGACY_SETTINGS_KEY];
    const hasLegacyPill = Boolean(raw && typeof raw === 'object' && Object.hasOwn(raw, 'pill'));
    const hasLegacyAllowEdits = Boolean(raw?.ask && typeof raw.ask === 'object' && Object.hasOwn(raw.ask, 'allowEdits'));
    if (ctx?.extensionSettings && (hasLegacyKey || hasLegacyPill || hasLegacyAllowEdits)) {
        const legacyRaw = ext[LEGACY_SETTINGS_KEY];
        const currentRaw = ext[SETTINGS_KEY];
        const migrated = {
            ...(legacyRaw && typeof legacyRaw === 'object' && !Array.isArray(legacyRaw) ? clone(legacyRaw) : {}),
            ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? clone(currentRaw) : {}),
        };
        migrated.entryMode = normalizeEntryModeFromRaw(raw);
        delete migrated.pill;
        if (migrated.ask && typeof migrated.ask === 'object' && Object.hasOwn(migrated.ask, 'allowEdits')) {
            delete migrated.ask.allowEdits;
        }
        ext[SETTINGS_KEY] = migrated;
        delete ext[LEGACY_SETTINGS_KEY];
        shouldSave = true;
    }
    const effectiveRaw = ext[SETTINGS_KEY] ?? raw;
    const seededInfo = seedDefaultCustomToolsIfNeeded(effectiveRaw);
    if (ctx?.extensionSettings && (!effectiveRaw || effectiveRaw.seededDefaultCustomTools !== true || seededInfo.seeded)) {
        const baseObj = effectiveRaw && typeof effectiveRaw === 'object' && !Array.isArray(effectiveRaw)
            ? clone(effectiveRaw)
            : {};
        baseObj.customTools = seededInfo.customTools;
        baseObj.seededDefaultCustomTools = true;
        ext[SETTINGS_KEY] = baseObj;
        shouldSave = true;
    }
    if (shouldSave) {
        ctx.saveSettingsDebounced?.();
    }
    const finalRaw = ext[SETTINGS_KEY] ?? effectiveRaw;
    const merged = merge(DEFAULT_SETTINGS, finalRaw);
    merged.skills = normalizeWorkbenchSkillsConfig(finalRaw?.skills);
    merged.customTools = seededInfo.customTools;
    merged.seededDefaultCustomTools = seededInfo.seededDefaultCustomTools;
    merged.uiMode = resolveUiMode(ctx);
    merged.entryMode = normalizeEntryModeFromRaw(finalRaw);
    merged.backgroundSystemNotification = finalRaw?.backgroundSystemNotification !== false;
    delete merged.pill;
    if (merged.ask && Object.hasOwn(merged.ask, 'allowEdits')) {
        delete merged.ask.allowEdits;
    }
    return merged;
}

export function writeSettings(next, ctx = getContext()) {
    if (!ctx?.extensionSettings) return false;
    const copy = clone(next) || {};
    if (copy.ask && typeof copy.ask === 'object' && Object.hasOwn(copy.ask, 'allowEdits')) {
        delete copy.ask.allowEdits;
    }
    copy.skills = normalizeWorkbenchSkillsConfig(copy.skills);
    copy.customTools = sanitizeCustomTools(copy.customTools);
    copy.seededDefaultCustomTools = copy.seededDefaultCustomTools === true || copy.customTools.length > 0;
    copy.uiMode = copy.uiMode === 'simple' ? 'simple' : 'advanced';
    copy.entryMode = normalizeEntryModeFromRaw(copy);
    copy.backgroundSystemNotification = copy.backgroundSystemNotification !== false;
    delete copy.pill;
    delete ctx.extensionSettings[LEGACY_SETTINGS_KEY];
    ctx.extensionSettings[SETTINGS_KEY] = copy;
    ctx.saveSettingsDebounced?.();
    return true;
}

function syncWorkbenchAiField(ctx, field, matcher, nextValue) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return 0;
    const roots = [ext[SETTINGS_KEY]?.ai, ext[LEGACY_SETTINGS_KEY]?.ai].filter(
        (bag) => bag && typeof bag === 'object' && !Array.isArray(bag),
    );
    if (!roots.length) return 0;
    let updated = 0;
    const visitBag = (bag) => {
        for (const [k, slotObj] of Object.entries(bag)) {
            if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) continue;
            if (syncNamedBinding(slotObj, field, matcher, nextValue)) {
                updated++;
            }
            if (k === 'targets') visitBag(slotObj);
        }
    };
    for (const root of roots) visitBag(root);
    return updated;
}

/**
 * Keeps Workbench's own AI bindings (`workbench.ai`, including Q&A and
 * target overrides) in sync with Connection Manager and Preset Manager
 * rename/delete events. Extension-owned settings are synchronized by each
 * extension itself.
 */
export function subscribeWorkbenchBindingLifecycle(ctx = getContext(), registry = defaultRegistry) {
    if (!ctx?.eventSource || !ctx?.eventTypes) return () => {};
    const syncAndPersist = (field, matcher, nextValue) => {
        const liveCtx = getContext() || ctx;
        const changed = syncWorkbenchAiField(liveCtx, field, matcher, nextValue);
        if (changed > 0) {
            liveCtx?.saveSettingsDebounced?.();
            registry?.notify?.();
        }
    };
    return subscribeBindingLifecycle(ctx.eventSource, ctx.eventTypes, {
        onChatConnectionRenamed: ({ oldName, newName }) => syncAndPersist('connection', oldName, newName),
        onPresetRenamed: ({ oldName, newName }) => syncAndPersist('preset', oldName, newName),
    });
}
