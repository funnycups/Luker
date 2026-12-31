// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench `hooks.backup` and `hooks.presetPack` implementations for
// Multi-Agent Orchestrator. Covers all 5 execution modes (`spec`, `single`,
// `agenda`, `loop`, `director`), recursive preset-ref collection/remapping,
// recursive `customTools` stripping, isolated `pack-*` library imports, and
// bidirectional Memory Graph handoff synchronization.

import {
    deepStripSecrets,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
    restoreObjectInPlace,
} from '../../lens-shared/model/settings-backup.js';
import { slugifyId, stripExecutableCustomTools } from '../../lens-shared/model/pack-utils.js';
import {
    createPresetRefCollector,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../lens-shared/model/preset-refs.js';
import { registerSkillScopeProvider } from '../../skills/scope-picker.js';
import { ORCH_EXECUTION_MODES, defaultSettings } from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { modeInfo } from './lens/i18n.js';
import { syncOrchestratorMemoryHandoff } from './memory-handoff.js';
import { ORCH_PRESET_MODES } from './preset-modes.js';
import { sanitizePresetEntry } from './preset-library.js';
import { sanitizeAllowedCardCustomToolsList } from './custom-tools-trust.js';
import { notifyOrchSettingsChanged } from './settings-events.js';
import { invalidateSkillInventory } from './skill-resolution.js';

const MODULE_NAME = 'orchestrator';
const VALID_MODES = new Set(ORCH_EXECUTION_MODES);
const PRESET_MODES_SET = new Set(ORCH_PRESET_MODES);
const PRESET_REF_KEYS = new Set(['promptPresetName', 'llmPresetName', 'llmNodePresetName']);
const LEGACY_ITERATION_AI_KEYS = Object.freeze([
    'requestApiPresetName',
    'requestLlmPresetName',
    'aiSuggestApiPresetName',
    'aiSuggestPresetName',
    'aiSuggestPromptPresetName',
]);

function stripLegacyIterationAiKeys(target) {
    if (!isPlainObject(target)) return target;
    for (const key of LEGACY_ITERATION_AI_KEYS) {
        if (Object.hasOwn(target, key)) delete target[key];
    }
    return target;
}

function writeWorkbenchTargetPreset(liveCtx, targetKey, presetValue) {
    const ext = liveCtx?.extensionSettings;
    if (!isPlainObject(ext)) return;
    if (!isPlainObject(ext.workbench)) ext.workbench = {};
    if (!isPlainObject(ext.workbench.ai)) ext.workbench.ai = {};
    if (!isPlainObject(ext.workbench.ai[targetKey])) ext.workbench.ai[targetKey] = {};
    ext.workbench.ai[targetKey].preset = sanitizeFeaturePresetRef(presetValue);
}
const RUNTIME_INT_RULES = Object.freeze({
    maxRecentMessages: { min: 1 },
    capsuleInjectPosition: { min: 0 },
    capsuleInjectDepth: { min: 0 },
    capsuleInjectRole: { min: 0 },
    reviewRerunMaxRounds: { min: 0 },
    nodeIterationMaxRounds: { min: 1 },
    toolCallRetryMax: { min: 0 },
    rpmLimit: { min: 0 },
});
const RUNTIME_STRING_KEYS = Object.freeze([
    'capsuleCustomInstruction',
    'singleAgentSystemPrompt',
    'singleAgentUserPromptTemplate',
]);

const ctx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

function ensureOrchSettings(liveCtx = ctx()) {
    const ext = liveCtx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return {};
    if (!isPlainObject(ext[MODULE_NAME])) {
        ext[MODULE_NAME] = structuredClone(defaultSettings);
    }
    return ext[MODULE_NAME];
}

function walkPresetRefs(node, visitor, seen = new WeakSet()) {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walkPresetRefs(node[i], visitor, seen);
        return;
    }
    for (const key of Object.keys(node)) {
        if (PRESET_REF_KEYS.has(key) && typeof node[key] === 'string') {
            visitor(node, key);
        } else if (node[key] && typeof node[key] === 'object') {
            walkPresetRefs(node[key], visitor, seen);
        }
    }
}

function collectEntryPresetRefs(entry, add) {
    walkPresetRefs(entry, (holder, key) => add(holder[key]));
}

function remapEntryPresetRefs(entry, remap) {
    if (!entry || typeof entry !== 'object') return entry;
    const clone = JSON.parse(JSON.stringify(entry));
    walkPresetRefs(clone, (holder, key) => {
        holder[key] = remapPresetRef(holder[key], remap);
    });
    return clone;
}

function allocatePackPresetId(library, activePresetId, entryName) {
    const slug = slugifyId(entryName || activePresetId || 'pack', 'pack').slice(0, 32) || 'pack';
    const base = `pack-${slug}`;
    if (!isPlainObject(library) || !Object.hasOwn(library, base)) return base;
    let index = 2;
    while (Object.hasOwn(library, `${base}-${index}`)) index += 1;
    return `${base}-${index}`;
}

function validateOrchestratorPackPayload(raw, { path = 'payload', errors = [], warnings = [], stripped = [] } = {}) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: i18n('Orchestration payload must be an object.') });
        return null;
    }
    if (hasPrototypePollution(raw)) {
        errors.push({ code: 'prototype_pollution', path, message: i18n('Unsafe property name detected in orchestration payload.') });
        return null;
    }
    if (exceedsMaxDepth(raw)) {
        errors.push({ code: 'max_depth_exceeded', path, message: i18n('Orchestration payload exceeds maximum safe nesting depth.') });
        return null;
    }

    const customToolsStripped = [];
    const noTools = stripExecutableCustomTools(raw, path, customToolsStripped);
    for (const itemPath of customToolsStripped) {
        if (!stripped.includes(itemPath)) stripped.push(itemPath);
    }
    if (customToolsStripped.length > 0) {
        warnings.push(i18nFormat('Stripped executable customTools for safety: ${0}', customToolsStripped.join(', ')));
    }

    const safe = deepStripSecrets(noTools, path, stripped, { stripLocalBindings: true, stripCustomTools: true });
    const mode = String(safe.executionMode || '').trim();
    if (!VALID_MODES.has(mode)) {
        errors.push({ code: 'invalid_mode', path: `${path}.executionMode`, message: i18nFormat('Unsupported orchestration mode "${0}".', mode) });
        return null;
    }

    const out = { executionMode: mode };
    for (const key of ['enabled', 'singleAgentModeEnabled', 'pauseMemoryAutoTasks']) {
        if (safe[key] !== undefined) {
            if (typeof safe[key] !== 'boolean') {
                errors.push({ code: 'invalid_boolean', path: `${path}.${key}`, message: i18nFormat('Field "${0}" must be a boolean.', key) });
            } else {
                out[key] = safe[key];
            }
        }
    }
    if (safe.activePresetId !== undefined) {
        out.activePresetId = String(safe.activePresetId || '').trim();
    }

    if (safe.presetEntry !== undefined) {
        if (!isPlainObject(safe.presetEntry)) {
            errors.push({ code: 'invalid_preset_entry', path: `${path}.presetEntry`, message: i18n('Orchestration presetEntry must be an object.') });
        } else {
            out.presetEntry = deepStripSecrets(safe.presetEntry, `${path}.presetEntry`, stripped, { stripLocalBindings: true, stripCustomTools: true });
        }
    }

    if (safe.runtime !== undefined) {
        if (!isPlainObject(safe.runtime)) {
            errors.push({ code: 'invalid_runtime', path: `${path}.runtime`, message: i18n('Orchestration runtime settings must be an object.') });
        } else {
            out.runtime = {};
            if (safe.runtime.includeWorldInfoWithPreset !== undefined) {
                if (typeof safe.runtime.includeWorldInfoWithPreset !== 'boolean') {
                    errors.push({ code: 'invalid_boolean', path: `${path}.runtime.includeWorldInfoWithPreset`, message: i18nFormat('Field "${0}" must be a boolean.', 'includeWorldInfoWithPreset') });
                } else {
                    out.runtime.includeWorldInfoWithPreset = safe.runtime.includeWorldInfoWithPreset;
                }
            }
            for (const [key, rule] of Object.entries(RUNTIME_INT_RULES)) {
                if (safe.runtime[key] === undefined) continue;
                const num = Number(safe.runtime[key]);
                if (!Number.isFinite(num) || !Number.isInteger(num) || num < rule.min) {
                    errors.push({ code: 'out_of_range', path: `${path}.runtime.${key}`, message: i18nFormat('Field "${0}" must be an integer >= ${1}.', key, rule.min) });
                } else {
                    out.runtime[key] = num;
                }
            }
            for (const key of RUNTIME_STRING_KEYS) {
                if (safe.runtime[key] === undefined) continue;
                if (typeof safe.runtime[key] !== 'string') {
                    errors.push({ code: 'invalid_string', path: `${path}.runtime.${key}`, message: i18nFormat('Field "${0}" must be a string.', key) });
                } else {
                    out.runtime[key] = safe.runtime[key];
                }
            }
        }
    }

    if (safe.presetBindings !== undefined) {
        if (!isPlainObject(safe.presetBindings)) {
            errors.push({ code: 'invalid_preset_bindings', path: `${path}.presetBindings`, message: i18n('Preset bindings must be an object.') });
        } else {
            out.presetBindings = {};
            if (safe.presetBindings.llmNode !== undefined) {
                out.presetBindings.llmNode = sanitizeFeaturePresetRef(safe.presetBindings.llmNode);
            }
            if (safe.presetBindings.request !== undefined) {
                out.presetBindings.request = sanitizeFeaturePresetRef(safe.presetBindings.request);
            }
        }
    }

    return errors.length === 0 ? out : null;
}

function extractOrchestratorPackPayload(_store, { stripped = [] } = {}) {
    const liveCtx = ctx();
    const orch = ensureOrchSettings(liveCtx);
    const mode = VALID_MODES.has(String(orch.executionMode || ''))
        ? String(orch.executionMode)
        : 'loop';
    const mgApi = liveCtx?.getExtensionApi?.('memory-graph');

    const out = {
        enabled: Boolean(orch.enabled),
        executionMode: mode,
        singleAgentModeEnabled: mode === 'single' || Boolean(orch.singleAgentModeEnabled),
        pauseMemoryAutoTasks: mode === 'director' && Boolean(mgApi?.isManagedByOrchestration?.()),
        runtime: {
            includeWorldInfoWithPreset: orch.includeWorldInfoWithPreset !== false,
        },
        presetBindings: {},
    };

    for (const key of Object.keys(RUNTIME_INT_RULES)) {
        if (Number.isFinite(Number(orch[key]))) out.runtime[key] = Math.trunc(Number(orch[key]));
    }
    for (const key of RUNTIME_STRING_KEYS) {
        if (typeof orch[key] === 'string' && orch[key] !== defaultSettings[key]) {
            out.runtime[key] = orch[key];
        }
    }

    const llmNode = sanitizeFeaturePresetRef(orch.llmNodePresetName);
    if (llmNode) out.presetBindings.llmNode = llmNode;
    if (Object.keys(out.presetBindings).length === 0) delete out.presetBindings;

    if (PRESET_MODES_SET.has(mode)) {
        const activeId = String(orch.activePresetIds?.[mode] || 'default');
        const entry = orch.presetLibraries?.[mode]?.[activeId];
        if (isPlainObject(entry)) {
            out.activePresetId = activeId;
            const noTools = stripExecutableCustomTools(entry, 'orchestrator.presetEntry', stripped);
            out.presetEntry = deepStripSecrets(noTools, 'orchestrator.presetEntry', stripped, { stripLocalBindings: true, stripCustomTools: true });
        }
    }

    return deepStripSecrets(out, 'orchestrator', stripped, { stripLocalBindings: true, stripCustomTools: true });
}

async function applyOrchestratorPackPayload(_store, payload, { ctx: overrideCtx = null } = {}) {
    if (!isPlainObject(payload)) return;
    const liveCtx = overrideCtx || ctx();
    const orch = ensureOrchSettings(liveCtx);
    const mode = VALID_MODES.has(String(payload.executionMode || ''))
        ? String(payload.executionMode)
        : String(orch.executionMode || 'loop');

    if (typeof payload.enabled === 'boolean') orch.enabled = payload.enabled;
    orch.executionMode = mode;
    orch.singleAgentModeEnabled = mode === 'single';

    if (isPlainObject(payload.runtime)) {
        if (typeof payload.runtime.includeWorldInfoWithPreset === 'boolean') {
            orch.includeWorldInfoWithPreset = payload.runtime.includeWorldInfoWithPreset;
        }
        for (const key of Object.keys(RUNTIME_INT_RULES)) {
            if (payload.runtime[key] !== undefined) orch[key] = payload.runtime[key];
        }
        for (const key of RUNTIME_STRING_KEYS) {
            if (typeof payload.runtime[key] === 'string') orch[key] = payload.runtime[key];
        }
    }

    if (isPlainObject(payload.presetBindings)) {
        if (payload.presetBindings.llmNode !== undefined) {
            orch.llmNodePresetName = sanitizeFeaturePresetRef(payload.presetBindings.llmNode);
        }
        if (payload.presetBindings.request !== undefined) {
            const iterRef = sanitizeFeaturePresetRef(payload.presetBindings.request);
            if (iterRef) {
                writeWorkbenchTargetPreset(liveCtx, 'orch', iterRef);
            }
        }
    }

    if (PRESET_MODES_SET.has(mode) && isPlainObject(payload.presetEntry)) {
        if (!isPlainObject(orch.presetLibraries)) orch.presetLibraries = {};
        if (!isPlainObject(orch.presetLibraries[mode])) orch.presetLibraries[mode] = {};
        if (!isPlainObject(orch.activePresetIds)) orch.activePresetIds = {};
        const noTools = stripExecutableCustomTools(payload.presetEntry, 'orchestrator.presetEntry', []);
        // Prevent mode sanitizers from re-seeding default executable customTools after stripping.
        if (isPlainObject(noTools)) {
            noTools.seededDefaultCustomTools = true;
            if (mode === 'spec') {
                noTools.spec = {
                    ...(isPlainObject(noTools.spec) ? noTools.spec : {}),
                    seededDefaultCustomTools: true,
                };
            }
        }
        const sanitized = sanitizePresetEntry(mode, noTools);
        const slotId = allocatePackPresetId(orch.presetLibraries[mode], payload.activePresetId, sanitized.name);
        orch.presetLibraries[mode][slotId] = sanitized;
        orch.activePresetIds[mode] = slotId;
    }

    invalidateSkillInventory();
    notifyOrchSettingsChanged();

    const mgApi = liveCtx?.getExtensionApi?.('memory-graph');
    if (orch.enabled && mode === 'director' && payload.pauseMemoryAutoTasks === true) {
        if (typeof mgApi?.setManagedByOrchestration === 'function') {
            const res = await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });
            if (res && res.ok === false) {
                throw new Error(res.error || 'Failed to hand off Memory Graph to Orchestration');
            }
        }
    } else if (orch.enabled && mode === 'director' && payload.pauseMemoryAutoTasks === false) {
        if (mgApi?.isManagedByOrchestration?.() && typeof mgApi?.setManagedByOrchestration === 'function') {
            const res = await mgApi.setManagedByOrchestration(false);
            if (res && res.ok === false) {
                throw new Error(res.error || 'Failed to release Memory Graph orchestration management');
            }
        }
    } else {
        await syncOrchestratorMemoryHandoff(liveCtx, { settings: orch });
    }
}

function collectOrchestratorPackPresetRefs(payload) {
    const collector = createPresetRefCollector();
    if (isPlainObject(payload?.presetBindings)) {
        collector.add(payload.presetBindings.llmNode);
        collector.add(payload.presetBindings.request);
    }
    if (isPlainObject(payload?.presetEntry)) {
        collectEntryPresetRefs(payload.presetEntry, (ref) => collector.add(ref));
    }
    return collector.list();
}

function remapOrchestratorPackPresetRefs(payload, remap) {
    if (!isPlainObject(payload)) return payload;
    const next = JSON.parse(JSON.stringify(payload));
    if (isPlainObject(next.presetBindings)) {
        if (next.presetBindings.llmNode !== undefined) {
            next.presetBindings.llmNode = remapPresetRef(next.presetBindings.llmNode, remap);
        }
        if (next.presetBindings.request !== undefined) {
            next.presetBindings.request = remapPresetRef(next.presetBindings.request, remap);
        }
    }
    if (isPlainObject(next.presetEntry)) {
        next.presetEntry = remapEntryPresetRefs(next.presetEntry, remap);
    }
    return next;
}

function describeOrchestratorPackPayload(payload) {
    if (!isPlainObject(payload)) return i18n('Orchestration');
    const parts = [];
    if (payload.enabled === false) parts.push(i18n('Off'));
    if (payload.executionMode) parts.push(modeInfo(payload.executionMode).label);
    if (payload.presetEntry?.name) parts.push(String(payload.presetEntry.name));
    return parts.join(' · ') || i18n('Orchestration');
}

function exportOrchestratorBackup(_store, { stripped = [] } = {}) {
    const orch = ensureOrchSettings(ctx());
    const noTools = stripExecutableCustomTools(orch, MODULE_NAME, stripped);
    const cleaned = deepStripSecrets(noTools, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true });
    if (isPlainObject(cleaned) && Object.hasOwn(cleaned, 'allowedCardCustomTools')) {
        delete cleaned.allowedCardCustomTools;
    }
    return {
        [MODULE_NAME]: cleaned,
    };
}

function normalizeOrchestratorBackup(raw, { errors = [], warnings = [], stripped = [] } = {}) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_backup', path: MODULE_NAME, message: i18n('Invalid orchestration backup section.') });
        return null;
    }
    if (hasPrototypePollution(raw) || exceedsMaxDepth(raw)) {
        errors.push({ code: 'unsafe_backup', path: MODULE_NAME, message: i18n('Unsafe orchestration backup data.') });
        return null;
    }
    const section = isPlainObject(raw[MODULE_NAME]) ? raw[MODULE_NAME] : raw;
    const customToolsStripped = [];
    const noTools = stripExecutableCustomTools(section, MODULE_NAME, customToolsStripped);
    for (const itemPath of customToolsStripped) {
        if (!stripped.includes(itemPath)) stripped.push(itemPath);
    }
    if (customToolsStripped.length > 0) {
        warnings.push(i18nFormat('Stripped executable customTools for safety: ${0}', customToolsStripped.join(', ')));
    }
    const cleaned = stripLegacyIterationAiKeys(
        deepStripSecrets(noTools, MODULE_NAME, stripped, { stripLocalBindings: true, stripCustomTools: true }),
    );
    if (isPlainObject(cleaned) && Object.hasOwn(cleaned, 'allowedCardCustomTools')) {
        delete cleaned.allowedCardCustomTools;
    }
    return {
        [MODULE_NAME]: cleaned,
    };
}

async function importOrchestratorBackup(_store, normalized, { ctx: overrideCtx = null } = {}) {
    if (!isPlainObject(normalized)) return;
    const liveCtx = overrideCtx || ctx();
    const orch = ensureOrchSettings(liveCtx);
    const preservedAllowed = sanitizeAllowedCardCustomToolsList(orch.allowedCardCustomTools);
    const incoming = isPlainObject(normalized[MODULE_NAME]) ? normalized[MODULE_NAME] : normalized;
    const sanitizedIncoming = stripLegacyIterationAiKeys({ ...incoming });
    delete sanitizedIncoming.allowedCardCustomTools;
    restoreObjectInPlace(orch, sanitizedIncoming, { preserveSecrets: true, preserveLocalBindings: true });
    stripLegacyIterationAiKeys(orch);
    orch.allowedCardCustomTools = preservedAllowed;
    orch.singleAgentModeEnabled = String(orch.executionMode || '') === 'single';
    invalidateSkillInventory();
    notifyOrchSettingsChanged();
    await syncOrchestratorMemoryHandoff(liveCtx, { settings: orch });
}

function collectOrchestratorBackupPresetRefs(section) {
    const collector = createPresetRefCollector();
    const orch = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
    if (isPlainObject(orch)) {
        collectEntryPresetRefs(orch, (ref) => collector.add(ref));
    }
    return collector.list();
}

function remapOrchestratorBackupPresetRefs(section, remap) {
    if (!isPlainObject(section)) return section;
    const next = JSON.parse(JSON.stringify(section));
    const orch = isPlainObject(next[MODULE_NAME]) ? next[MODULE_NAME] : next;
    if (isPlainObject(orch)) {
        const remapped = remapEntryPresetRefs(orch, remap);
        if (isPlainObject(next[MODULE_NAME])) next[MODULE_NAME] = remapped;
        else return remapped;
    }
    return next;
}

function summarizeOrchestratorBackup(section) {
    const orch = isPlainObject(section?.[MODULE_NAME]) ? section[MODULE_NAME] : section;
    if (!isPlainObject(orch)) return i18n('Orchestration');
    if (!orch.enabled) return `${i18n('Orchestration')}: ${i18n('Off')}`;
    const modeLabel = modeInfo(String(orch.executionMode || 'loop')).label;
    return `${i18n('Orchestration')} (${modeLabel})`;
}

export const ORCHESTRATOR_BACKUP_HOOK = Object.freeze({
    sections: Object.freeze([MODULE_NAME]),
    export: exportOrchestratorBackup,
    normalize: normalizeOrchestratorBackup,
    import: importOrchestratorBackup,
    presetRefs: collectOrchestratorBackupPresetRefs,
    remapPresetRefs: remapOrchestratorBackupPresetRefs,
    summary: summarizeOrchestratorBackup,
});

export const ORCHESTRATOR_PRESET_PACK_HOOK = Object.freeze({
    kind: 'orchestrator',
    label: () => i18n('Orchestration'),
    validate: validateOrchestratorPackPayload,
    extract: extractOrchestratorPackPayload,
    apply: applyOrchestratorPackPayload,
    describe: describeOrchestratorPackPayload,
    presetRefs: collectOrchestratorPackPresetRefs,
    remapPresetRefs: remapOrchestratorPackPresetRefs,
    readFeature: () => Boolean(ensureOrchSettings(ctx()).enabled),
    writeFeature: async (store, enabled) => {
        store.set('enabled', Boolean(enabled));
        await syncOrchestratorMemoryHandoff(ctx());
    },
});

registerSkillScopeProvider('orch-preset', (liveContext) => {
    const targetCtx = liveContext || ctx();
    const libs = targetCtx?.extensionSettings?.[MODULE_NAME]?.presetLibraries;
    if (!isPlainObject(libs)) return [];
    const out = [];
    for (const mode of ORCH_PRESET_MODES) {
        const table = libs[mode];
        if (!isPlainObject(table)) continue;
        for (const id of Object.keys(table)) {
            const entry = table[id];
            const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
            if (!name) continue;
            out.push({ mode, name });
        }
    }
    return out;
});
