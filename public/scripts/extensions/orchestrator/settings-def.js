// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestrator settings declaration (lens-shared/settings-schema, apiVersion 1).
// Registered with the Workbench when available; rendered natively in the
// Extensions drawer otherwise, covering every orchestrator setting. Preset
// library editing stays in the Orchestration workspace (overlay when native).

import { createObjectStore } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { openWorkspaceInPopup } from '../../lens-shared/workspace-popup.js';
import { getCharacterSavedExecutionModeByAvatar } from './character-overrides.js';
import { ORCH_EXECUTION_MODES } from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { modeInfo } from './lens/i18n.js';
import { createOrchWorkspace } from './lens/index.js';
import { applyOrchestratorTier, detectOrchestratorTier } from './lens/simple-presets.js';
import { notifyOrchSettingsChanged, subscribeOrchSettings } from './settings-events.js';
import {
    ORCH_AI_SLOTS,
    orchestratorBackupHook,
    orchestratorPresetPackHook,
    orchestratorWasConfiguredAtStartup,
} from './workbench-hooks.js';

const MODULE_NAME = 'orchestrator';
const ctx = () => globalThis.Luker?.getContext?.();
const T = (text) => () => i18n(text);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function settingsRoot() {
    const c = ctx();
    if (!c) return null;
    c.extensionSettings = c.extensionSettings || {};
    if (!isObj(c.extensionSettings[MODULE_NAME])) c.extensionSettings[MODULE_NAME] = {};
    return c.extensionSettings[MODULE_NAME];
}

const objectStore = createObjectStore({
    root: settingsRoot,
    save: () => ctx()?.saveSettingsDebounced?.(),
});

/** The store the orchestrator hands to its settings declaration. */
export const orchestratorSettingsStore = Object.freeze({
    get: (path) => objectStore.get(path),
    set(path, value) {
        objectStore.set(path, value);
        notifyOrchSettingsChanged();
    },
    subscribe(listener) {
        const off = subscribeOrchSettings(listener);
        const c = ctx();
        const evt = c?.eventTypes?.SETTINGS_UPDATED;
        if (evt) c.eventSource?.on?.(evt, listener);
        return () => {
            off();
            if (evt) c.eventSource?.removeListener?.(evt, listener);
        };
    },
});

function presetOptions(mode) {
    const lib = settingsRoot()?.presetLibraries?.[mode];
    const entries = isObj(lib) ? Object.entries(lib) : [];
    return entries
        .filter(([, entry]) => isObj(entry))
        .map(([id, entry]) => ({ value: id, label: String(entry.name || id) }));
}

function capsulePositions() {
    const p = ctx()?.constants?.wiPosition || {};
    return [
        [p.before, 'Before Character Definitions'], [p.after, 'After Character Definitions'],
        [p.ANTop, 'Before Author\'s Note'], [p.ANBottom, 'After Author\'s Note'],
        [p.EMTop, 'Before Example Messages'], [p.EMBottom, 'After Example Messages'],
        [p.atDepth, 'At Chat Depth'],
    ].filter(([v]) => v !== undefined).map(([value, label]) => ({ value, label: T(label) }));
}

function capsuleRoles() {
    const r = ctx()?.constants?.promptRoles || {};
    return [[r.SYSTEM, 'System'], [r.USER, 'User'], [r.ASSISTANT, 'Assistant']]
        .filter(([v]) => v !== undefined)
        .map(([value, label]) => ({ value, label: T(label) }));
}

const atDepth = (s) => Number(s.capsuleInjectPosition) === Number(ctx()?.constants?.wiPosition?.atDepth);

const TIER_STATUS = {
    'light-guide': T('Light Story Guide'),
    'director-standard': T('Standard Director Stage'),
    'director-memory': T('Auto Memory Director'),
};

function describeStatus(s) {
    if (!s.enabled) return i18n('Off');
    const mode = String(s.executionMode || 'loop');
    const preset = presetOptions(mode).find(o => o.value === s.get(`activePresetIds.${mode}`));
    return preset ? i18nFormat('${0} · ${1}', modeInfo(mode).label, preset.label) : modeInfo(mode).label;
}

function currentAvatar() {
    const c = ctx();
    if (!c || c.groupId) return '';
    const ch = Array.isArray(c.characters) ? c.characters[c.characterId] : null;
    return String(ch?.avatar || '').trim();
}

const CAPTURE_FIELDS = Object.freeze(['enabled', 'executionMode', 'singleAgentModeEnabled', 'activePresetIds.loop', 'activePresetIds.director']);

const workspace = createOrchWorkspace({ isEnabled: () => true, advancedOnly: false });

/** @type {import('../../lens-shared/settings-schema/core.js').SettingsDef} */
export const ORCHESTRATOR_SETTINGS_DEF = Object.freeze({
    apiVersion: 1,
    id: 'orchestrator',
    extension: 'orchestrator',
    title: T('Orchestration'),
    description: T('Multi-step story direction and plot guidance before replies'),
    icon: 'orch',
    tone: 'orch',
    order: 40,
    advanced: true,
    workspace: 'orch',
    store: orchestratorSettingsStore,
    master: { key: 'enabled', label: T('Enable orchestration') },
    status: describeStatus,
    groups: [
        {
            id: 'basic',
            title: T('Common'),
            simple: true,
            fields: [
                {
                    key: 'executionMode',
                    type: 'select',
                    label: T('Orchestration mode'),
                    options: () => ORCH_EXECUTION_MODES.map(mode => ({ value: mode, label: () => modeInfo(mode).label })),
                    describe: (s) => modeInfo(String(s.executionMode || 'loop')).hint,
                    help: T('How the agents run before each reply. The research loop is lightest; the director team is the most thorough.'),
                },
                ...ORCH_EXECUTION_MODES.map(mode => ({
                    key: `activePresetIds.${mode}`,
                    type: 'select',
                    label: T('Preset'),
                    options: () => presetOptions(mode),
                    visibleWhen: (s) => String(s.executionMode || 'loop') === mode,
                    help: T('Which saved orchestration preset this mode uses. Edit presets in the Orchestration workspace.'),
                })),
                { key: 'includeWorldInfoWithPreset', type: 'toggle', label: T('Include world info in agent requests') },
            ],
        },
        {
            id: 'ai',
            title: T('Background models'),
            fields: [
                { key: 'llmNodeApiPresetName', type: 'connection-profile', label: T('Sub-agent API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                { key: 'llmNodePresetName', type: 'preset-ref', label: T('Sub-agent preset'), builtin: 'agent-director' },
                { key: 'requestApiPresetName', type: 'connection-profile', label: T('Assistant API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                { key: 'requestLlmPresetName', type: 'preset-ref', label: T('Assistant preset'), emptyLabel: () => i18n('Built-in default') },
            ],
        },
        {
            id: 'capsule',
            title: T('Guidance injection'),
            collapsed: true,
            help: T('Where the orchestration result (the guidance capsule) is inserted into the main prompt.'),
            fields: [
                { key: 'capsuleInjectPosition', type: 'select', label: T('Injection position'), options: capsulePositions },
                { key: 'capsuleInjectDepth', type: 'number', label: T('Injection depth'), min: 0, max: 10000, visibleWhen: atDepth },
                { key: 'capsuleInjectRole', type: 'select', label: T('Injection role'), options: capsuleRoles, visibleWhen: atDepth },
                { key: 'capsuleCustomInstruction', type: 'textarea', rows: 5, label: T('Guidance instruction') },
            ],
        },
        {
            id: 'runtime',
            title: T('Advanced settings'),
            collapsed: true,
            fields: [
                { key: 'maxRecentMessages', type: 'number', label: T('Recent messages read by agents'), min: 1, max: 100 },
                { key: 'nodeIterationMaxRounds', type: 'number', label: T('Max tool rounds per agent'), min: 1, max: 120 },
                { key: 'reviewRerunMaxRounds', type: 'number', label: T('Max review reruns'), min: 0, max: 10 },
                { key: 'toolCallRetryMax', type: 'number', label: T('Tool-call retries'), min: 0, max: 10 },
                { key: 'rpmLimit', type: 'number', label: T('RPM limit (0 = unlimited)'), min: 0, max: 10000 },
                { key: 'singleAgentModeEnabled', type: 'toggle', label: T('Single assistant mode') },
                { key: 'singleAgentSystemPrompt', type: 'textarea', rows: 6, label: T('Single assistant system prompt'), visibleWhen: s => Boolean(s.singleAgentModeEnabled) || s.executionMode === 'single' },
                { key: 'singleAgentUserPromptTemplate', type: 'textarea', rows: 4, label: T('Single assistant user prompt template'), visibleWhen: s => Boolean(s.singleAgentModeEnabled) || s.executionMode === 'single' },
                { key: 'requestSystemPrompt', type: 'textarea', rows: 6, label: T('Assistant system prompt') },
            ],
        },
    ],
    links: [
        {
            id: 'open-orch',
            label: T('Open Orchestration'),
            icon: 'diagram-project',
            workspace: 'orch',
            open: { chrome: 'focused' },
            run: () => openWorkspaceInPopup(workspace, { title: i18n('Orchestration') }),
        },
    ],
    quickTiers: {
        label: T('Orchestration Boost'),
        openLabel: T('Plot notes'),
        help: T('Dispatches background scouts and directors before replying. Higher Token usage — pair with a fast budget Background Helper API.'),
        tiers: [
            { id: 'off', label: T('Off (Simple)'), status: T('Not enabled'), apply: () => applyOrchestratorTier('off') },
            { id: 'light-guide', label: T('Light guide'), status: TIER_STATUS['light-guide'], apply: () => applyOrchestratorTier('light-guide') },
            { id: 'director-standard', label: T('Director mode'), status: TIER_STATUS['director-standard'], apply: () => applyOrchestratorTier('director-standard') },
            { id: 'director-memory', label: T('Memory director'), status: TIER_STATUS['director-memory'], requires: ['memory-graph'], apply: () => applyOrchestratorTier('director-memory') },
        ],
        detect: () => detectOrchestratorTier(),
        describe: () => {
            const tier = detectOrchestratorTier();
            if (tier === 'off') return i18n('Not enabled');
            return TIER_STATUS[tier] ? TIER_STATUS[tier]() : i18n('Custom advanced orchestration');
        },
        capture: (store, { owner = 'global', previous = {} } = {}) => {
            const out = {};
            for (const key of CAPTURE_FIELDS) out[key] = clone(store.get(key));
            // 自带编排模式的角色卡会临时改写全局 executionMode：回存全局时沿用原全局值，避免污染其他卡
            const avatar = currentAvatar();
            if (owner === 'global' && avatar && previous?.executionMode && getCharacterSavedExecutionModeByAvatar(ctx(), avatar)) {
                out.executionMode = previous.executionMode;
            }
            return out;
        },
        restore: (_store, patch) => {
            for (const [key, value] of Object.entries(patch || {})) {
                if (!CAPTURE_FIELDS.includes(key)) continue;
                objectStore.set(key, clone(value));
            }
            notifyOrchSettingsChanged();
        },
        check: (store) => {
            const missing = [];
            const want = [['enabled', 'boolean'], ['executionMode', 'string'], ['singleAgentModeEnabled', 'boolean'], ['activePresetIds', 'object']];
            for (const [key, type] of want) {
                const value = store.get(key);
                if (value === undefined || value === null || typeof value !== type) missing.push(`orchestrator.${key}`);
            }
            return { ok: missing.length === 0, missing };
        },
    },
    hooks: {
        wasConfiguredAtStartup: orchestratorWasConfiguredAtStartup,
        aiSlots: ORCH_AI_SLOTS,
        backup: orchestratorBackupHook,
        presetPack: orchestratorPresetPackHook,
        runPanelProducer: (store) => Boolean(store.get('enabled')),
        askSnapshot: (store) => ({
            enabled: Boolean(store.get('enabled')),
            executionMode: String(store.get('executionMode') || ''),
            tier: detectOrchestratorTier() || 'custom',
        }),
    },
});

let mounted = null;

/** Registers with the Workbench, or renders the full native drawer. */
export function mountOrchestratorSettings(blockId) {
    mounted?.destroy?.();
    mounted = mountExtensionSettings(ORCHESTRATOR_SETTINGS_DEF, { host: '#extensions_settings2', id: blockId });
    return mounted;
}

/** Re-reads values into whichever surface is showing. */
export function refreshOrchestratorSettings() {
    mounted?.refresh?.();
}
