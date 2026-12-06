// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestrator's Workbench integration hooks (declared in settings-def.js):
// backup section, the shareable "orchestrator" preset-pack payload, the AI
// slot and the new-account probe. Only the orchestrator's own settings are
// written; Memory Graph is reached through its public API.

import { i18n } from './i18n.js';
import { notifyOrchSettingsChanged } from './settings-events.js';
import { byteLengthUtf8, clampInt, deepStripSecrets, isPlainObject, slugifyId, trimStr } from '../../lens-shared/model/pack-utils.js';
import { restoreObjectInPlace } from '../../lens-shared/model/settings-backup.js';
import { createPresetRefCollector, sanitizeFeaturePresetRef } from '../../lens-shared/model/preset-refs.js';

const ORCH_KEY = 'orchestrator';
const VALID_BACKUP_MODES = new Set(['spec', 'single', 'loop', 'agenda', 'director', 'plan_execute', 'pipeline']);
const VALID_PACK_MODES = new Set(['loop', 'director', 'agenda', 'plan_execute', 'pipeline']);
const MAX_PROMPT_LEN = 32000;
const MAX_ENTRY_BYTES = 320 * 1024;
const RUNTIME_BOOL_KEYS = Object.freeze(['includeWorldInfoWithPreset']);
const RUNTIME_INT_BOUNDS = Object.freeze({
    maxRecentMessages: { min: 1, max: 100 },
    capsuleInjectPosition: { min: 0, max: 10 },
    capsuleInjectDepth: { min: 0, max: 100 },
    capsuleInjectRole: { min: 0, max: 4 },
    reviewRerunMaxRounds: { min: 0, max: 10 },
    nodeIterationMaxRounds: { min: 1, max: 120 },
    toolCallRetryMax: { min: 0, max: 10 },
});
const ENTRY_PRESET_KEYS = Object.freeze(['promptPresetName', 'llmPresetName', 'chatCompletionPresetName', 'openAIPresetName', 'agentPromptPresetName']);
const ENTRY_CHILD_KEYS = Object.freeze(['subAgents', 'agents', 'nodes', 'planner', 'director', 'reviewers']);

const ctx = () => globalThis.Luker?.getContext?.();

function orchSettings() {
    const c = ctx();
    if (!c) return null;
    c.extensionSettings = c.extensionSettings || {};
    if (!isPlainObject(c.extensionSettings[ORCH_KEY])) c.extensionSettings[ORCH_KEY] = {};
    return c.extensionSettings[ORCH_KEY];
}

function memoryApi() {
    const api = ctx()?.getExtensionApi?.('memory-graph');
    return api && typeof api === 'object' ? api : null;
}

/** Collects preset names referenced by an orchestration preset entry (agents, planner, nodes ...). */
export function collectEntryPresetRefs(entry, add, depth = 0) {
    if (!entry || typeof entry !== 'object' || depth > 10) return;
    if (Array.isArray(entry)) {
        for (const item of entry) collectEntryPresetRefs(item, add, depth + 1);
        return;
    }
    for (const k of ENTRY_PRESET_KEYS) {
        if (typeof entry[k] === 'string') add(entry[k]);
    }
    for (const childKey of ENTRY_CHILD_KEYS) {
        if (entry[childKey] && typeof entry[childKey] === 'object') collectEntryPresetRefs(entry[childKey], add, depth + 1);
    }
}

/** Re-maps preset names inside an orchestration preset entry in place. */
export function remapEntryPresetRefs(entry, remap, depth = 0) {
    if (!entry || typeof entry !== 'object' || depth > 10) return;
    if (Array.isArray(entry)) {
        for (const item of entry) remapEntryPresetRefs(item, remap, depth + 1);
        return;
    }
    for (const k of ENTRY_PRESET_KEYS) {
        if (typeof entry[k] === 'string' && entry[k].trim()) entry[k] = remap(entry[k]);
    }
    for (const childKey of ENTRY_CHILD_KEYS) {
        if (entry[childKey] && typeof entry[childKey] === 'object') remapEntryPresetRefs(entry[childKey], remap, depth + 1);
    }
}

function forEachLibraryEntry(orch, fn) {
    if (!isPlainObject(orch?.presetLibraries)) return;
    for (const modeMap of Object.values(orch.presetLibraries)) {
        if (!isPlainObject(modeMap)) continue;
        for (const entry of Object.values(modeMap)) fn(entry);
    }
}

/** Strips executable custom-tool code from preset libraries (never trusted from a file). */
function stripCustomTools(orch) {
    forEachLibraryEntry(orch, (preset) => {
        if (!isPlainObject(preset)) return;
        if (Object.hasOwn(preset, 'customTools')) delete preset.customTools;
        if (Array.isArray(preset.subAgents)) {
            for (const agent of preset.subAgents) {
                if (isPlainObject(agent) && Object.hasOwn(agent, 'customTools')) delete agent.customTools;
            }
        }
    });
}

function invalid(strict) {
    if (strict) throw new Error(i18n('Invalid backup data'));
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

export const orchestratorBackupHook = Object.freeze({
    sections: ['orchestrator'],
    export() {
        return { orchestrator: JSON.parse(JSON.stringify(orchSettings() || {})) };
    },
    normalize(sections, { strict = false, stripLocalBindings = false } = {}) {
        const block = sections.orchestrator;
        if (!isPlainObject(block)) return {};
        for (const key of ['enabled', 'singleAgentModeEnabled', 'includeWorldInfoWithPreset']) {
            if (block[key] !== undefined && typeof block[key] !== 'boolean') {
                invalid(strict);
                delete block[key];
            }
        }
        if (block.executionMode !== undefined && !VALID_BACKUP_MODES.has(block.executionMode)) {
            invalid(strict);
            delete block.executionMode;
        }
        if (strict || stripLocalBindings) stripCustomTools(block);
        return { orchestrator: block };
    },
    import(_store, sections, { preserveLocalBindings = false } = {}) {
        if (!isPlainObject(sections.orchestrator)) return;
        const c = ctx();
        c.extensionSettings[ORCH_KEY] = restoreObjectInPlace(c.extensionSettings[ORCH_KEY], sections.orchestrator, { preserveLocalBindings });
        c.saveSettingsDebounced?.();
        notifyOrchSettingsChanged();
    },
    presetRefs(sections) {
        const list = [];
        const add = createPresetRefCollector(list);
        const orch = sections.orchestrator;
        add(orch?.llmNodePresetName);
        forEachLibraryEntry(orch, entry => collectEntryPresetRefs(entry, add));
        return list;
    },
    remapPresetRefs(sections, remap) {
        const orch = sections.orchestrator;
        if (!isPlainObject(orch)) return;
        if (typeof orch.llmNodePresetName === 'string' && orch.llmNodePresetName.trim()) orch.llmNodePresetName = remap(orch.llmNodePresetName);
        forEachLibraryEntry(orch, entry => remapEntryPresetRefs(entry, remap));
    },
    summary(sections) {
        return { enabled: Boolean(sections.orchestrator?.enabled) };
    },
});

// ---------------------------------------------------------------------------
// Preset pack (kind "orchestrator")
// ---------------------------------------------------------------------------

function validateOrchestratorPayload(raw, { path, errors, stripped }) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: '编排配置（payload）必须是对象。' });
        return null;
    }
    const mode = String(raw.executionMode || '').trim().toLowerCase();
    if (!VALID_PACK_MODES.has(mode)) {
        errors.push({
            code: 'invalid_orch_mode',
            path: `${path}.executionMode`,
            message: `编排运行模式不合法（仅支持 loop / director / agenda / plan_execute / pipeline）：${raw.executionMode || '(空)'}`,
        });
        return null;
    }
    const out = { executionMode: mode };
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.singleAgentModeEnabled === 'boolean') out.singleAgentModeEnabled = raw.singleAgentModeEnabled;
    if (typeof raw.pauseMemoryAutoTasks === 'boolean') out.pauseMemoryAutoTasks = raw.pauseMemoryAutoTasks;
    if (typeof raw.activePresetId === 'string' && raw.activePresetId.trim()) {
        out.activePresetId = trimStr(raw.activePresetId, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    }
    if (raw.presetEntry !== undefined) {
        if (!isPlainObject(raw.presetEntry)) {
            errors.push({ code: 'invalid_orch_entry', path: `${path}.presetEntry`, message: '编排方案主体（presetEntry）必须是对象。' });
            return null;
        }
        const cleanedEntry = deepStripSecrets(raw.presetEntry, `${path}.presetEntry`, stripped);
        if (byteLengthUtf8(JSON.stringify(cleanedEntry)) > MAX_ENTRY_BYTES) {
            errors.push({ code: 'orch_entry_too_large', path: `${path}.presetEntry`, message: '编排方案主体体积超出安全上限。' });
            return null;
        }
        out.presetEntry = cleanedEntry;
    }
    if (raw.runtime !== undefined) {
        if (!isPlainObject(raw.runtime)) {
            errors.push({ code: 'invalid_orch_runtime', path: `${path}.runtime`, message: '编排运行参数（runtime）必须是对象。' });
            return null;
        }
        const rt = {};
        for (const k of RUNTIME_BOOL_KEYS) {
            if (typeof raw.runtime[k] === 'boolean') rt[k] = raw.runtime[k];
        }
        for (const [k, bounds] of Object.entries(RUNTIME_INT_BOUNDS)) {
            if (raw.runtime[k] !== undefined) rt[k] = clampInt(raw.runtime[k], bounds.min, bounds.max, bounds.min);
        }
        if (typeof raw.runtime.capsuleCustomInstruction === 'string' && raw.runtime.capsuleCustomInstruction.length <= MAX_PROMPT_LEN) {
            rt.capsuleCustomInstruction = raw.runtime.capsuleCustomInstruction;
        }
        if (Object.keys(rt).length > 0) out.runtime = rt;
    }
    if (isPlainObject(raw.presetBindings)) {
        const llmNode = sanitizeFeaturePresetRef(raw.presetBindings.llmNode);
        if (llmNode) out.presetBindings = { llmNode };
    }
    return out;
}

function extractOrchestratorPayload(_store, { stripped = [] } = {}) {
    const orch = orchSettings() || {};
    const rawMode = String(orch.executionMode || 'loop').trim().toLowerCase();
    const executionMode = VALID_PACK_MODES.has(rawMode) ? rawMode : 'loop';
    const activePresetId = trimStr(orch.activePresetIds?.[executionMode] || '', 64);
    const modeLib = isPlainObject(orch.presetLibraries?.[executionMode]) ? orch.presetLibraries[executionMode] : {};
    const rawEntry = (activePresetId && isPlainObject(modeLib[activePresetId]))
        ? modeLib[activePresetId]
        : Object.values(modeLib).find(v => isPlainObject(v)) || null;
    const out = {
        enabled: Boolean(orch.enabled),
        executionMode,
        singleAgentModeEnabled: Boolean(orch.singleAgentModeEnabled),
        pauseMemoryAutoTasks: executionMode === 'director' && Boolean(memoryApi()?.isManagedByOrchestration?.()),
    };
    if (activePresetId) out.activePresetId = activePresetId;
    if (rawEntry) out.presetEntry = deepStripSecrets(rawEntry, 'orchestrator.presetEntry', stripped);
    const runtime = {};
    for (const k of RUNTIME_BOOL_KEYS) {
        if (typeof orch[k] === 'boolean') runtime[k] = orch[k];
    }
    for (const [k, bounds] of Object.entries(RUNTIME_INT_BOUNDS)) {
        if (orch[k] !== undefined && orch[k] !== null && orch[k] !== '') runtime[k] = clampInt(orch[k], bounds.min, bounds.max, bounds.min);
    }
    if (typeof orch.capsuleCustomInstruction === 'string' && orch.capsuleCustomInstruction.trim()) {
        runtime.capsuleCustomInstruction = orch.capsuleCustomInstruction;
    }
    if (Object.keys(runtime).length > 0) out.runtime = runtime;
    const llmNodeRef = sanitizeFeaturePresetRef(orch.llmNodePresetName);
    if (llmNodeRef) out.presetBindings = { llmNode: llmNodeRef };
    return out;
}

function applyOrchestratorPayload(_store, o, { meta = null, remapPresetRef = (n) => n, isApplicablePresetRef = () => true } = {}) {
    const orch = orchSettings();
    const mode = o.executionMode;
    orch.enabled = typeof o.enabled === 'boolean' ? o.enabled : true;
    orch.executionMode = mode;
    if (typeof o.singleAgentModeEnabled === 'boolean') orch.singleAgentModeEnabled = o.singleAgentModeEnabled;
    orch.presetLibraries = isPlainObject(orch.presetLibraries) ? orch.presetLibraries : {};
    orch.presetLibraries[mode] = isPlainObject(orch.presetLibraries[mode]) ? orch.presetLibraries[mode] : {};
    orch.activePresetIds = isPlainObject(orch.activePresetIds) ? orch.activePresetIds : {};
    if (isPlainObject(o.presetEntry)) {
        // 写入独立社区槽位，永不覆盖内置 default / default-full
        const safeSlotId = `pack-${slugifyId(meta?.id || meta?.name || 'custom', 'custom').replace(/[^a-z0-9_-]/g, '').slice(0, 32)}`;
        const entryCopy = JSON.parse(JSON.stringify(o.presetEntry));
        remapEntryPresetRefs(entryCopy, remapPresetRef);
        entryCopy.id = safeSlotId;
        entryCopy.name = trimStr(meta?.name || entryCopy.name, 40) || '导入方案';
        orch.presetLibraries[mode][safeSlotId] = entryCopy;
        orch.activePresetIds[mode] = safeSlotId;
    } else if (o.activePresetId) {
        orch.activePresetIds[mode] = o.activePresetId;
    }
    if (isPlainObject(o.runtime)) {
        for (const [k, v] of Object.entries(o.runtime)) orch[k] = v;
    }
    if (o.pauseMemoryAutoTasks) memoryApi()?.setManagedByOrchestration?.(true);
    if (o.presetBindings?.llmNode) {
        const mapped = remapPresetRef(o.presetBindings.llmNode);
        if (isApplicablePresetRef(mapped)) orch.llmNodePresetName = mapped;
    }
    ctx()?.saveSettingsDebounced?.();
    notifyOrchSettingsChanged();
}

function describeOrchestratorPayload(o) {
    const modeMap = {
        loop: '轻量循环助手 (Loop)',
        director: '导演剧场 (Director)',
        agenda: '议程协作 (Agenda)',
        plan_execute: '计划执行',
        pipeline: '流水线编排',
    };
    const parts = [modeMap[o.executionMode] || o.executionMode];
    if (o.presetEntry?.name) parts.push(`方案「${o.presetEntry.name}」`);
    if (o.pauseMemoryAutoTasks) parts.push('自动暂停记忆图重复任务防双跑');
    return parts.join(' · ');
}

export const orchestratorPresetPackHook = Object.freeze({
    kind: 'orchestrator',
    label: () => i18n('Orchestration Boost'),
    validate: validateOrchestratorPayload,
    extract: extractOrchestratorPayload,
    apply: applyOrchestratorPayload,
    describe: describeOrchestratorPayload,
    presetRefs(payload) {
        const list = [];
        const add = createPresetRefCollector(list);
        add(payload?.presetBindings?.llmNode);
        if (isPlainObject(payload?.presetEntry)) collectEntryPresetRefs(payload.presetEntry, add);
        return list;
    },
});

export const ORCH_AI_SLOTS = Object.freeze([
    {
        id: 'orchSubagent',
        label: () => i18n('Orchestration · Sub-assistant model'),
        note: () => i18n('Background scouts, reviewers, and notetakers in Director or Light Guide'),
        connection: { key: 'llmNodeApiPresetName', kind: 'chat' },
        preset: { key: 'llmNodePresetName', builtinDefault: 'agent-director' },
    },
]);

export function orchestratorWasConfiguredAtStartup(readStartup) {
    const value = readStartup(ORCH_KEY);
    return value !== undefined && value !== null;
}
