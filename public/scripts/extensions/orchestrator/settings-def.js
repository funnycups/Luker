// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestrator settings declaration (lens-shared/settings-schema, apiVersion 1).
// Registered with the Workbench when available; rendered natively in the
// Extensions drawer otherwise, covering every orchestrator setting. Preset
// library editing stays in the Orchestration workspace (overlay when native).

import { createObjectStore } from '../../lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { openWorkspaceInPopup } from '../../lens-shared/workspace-popup.js';
import {
    DEFAULT_CAPSULE_CUSTOM_INSTRUCTION,
    DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT,
    DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE,
    ORCH_EXECUTION_MODES,
    getDefaultRequestSystemPrompt,
} from './defaults.js';
import {
    getCharacterActivePresetId,
    getCharacterIndexByAvatar,
    getRuntimePresetScope,
} from './character-overrides.js';
import { i18n, i18nFormat } from './i18n.js';
import { modeInfo } from './lens/i18n.js';
import { createOrchWorkspace } from './lens/index.js';
import { ORCH_PRESET_MODES } from './preset-modes.js';
import {
    getActivePreset,
    getActivePresetId,
    getPreset,
    listPresets,
    setActivePresetId,
} from './preset-library.js';
import { syncOrchestratorMemoryHandoff } from './memory-handoff.js';
import {
    ORCHESTRATOR_QUICK_TIERS,
    isCoordinatedOrchHandoffActive,
    wasOrchestratorConfiguredAtStartup,
} from './quick-tiers.js';
import { ORCHESTRATOR_BACKUP_HOOK, ORCHESTRATOR_PRESET_PACK_HOOK } from './workbench-hooks.js';
import { notifyOrchSettingsChanged, subscribeOrchSettings } from './settings-events.js';
import { invalidateSkillInventory } from './skill-resolution.js';
import { getCurrentAvatar } from './snapshot-cache.js';

const ORCH_AI_SLOTS = Object.freeze([
    {
        id: 'orchSubagent',
        label: () => i18n('Orchestration · Sub-assistant model'),
        note: () => i18n('Background scouts, reviewers, and notetakers in Director or Light Guide'),
        connection: { key: 'llmNodeApiPresetName', kind: 'chat' },
        preset: { key: 'llmNodePresetName', builtinDefault: 'agent-director' },
    },
]);

const MODULE_NAME = 'orchestrator';
const ctx = () => globalThis.Luker?.getContext?.();
const T = (text) => () => i18n(text);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function settingsRoot() {
    const c = ctx();
    if (!c) return null;
    if (!c.extensionSettings) c.extensionSettings = {};
    if (!isObj(c.extensionSettings[MODULE_NAME])) c.extensionSettings[MODULE_NAME] = {};
    return c.extensionSettings[MODULE_NAME];
}

const objectStore = createObjectStore({
    root: settingsRoot,
    save: () => ctx()?.saveSettingsDebounced?.(),
});

const PRESET_MODE_SET = new Set(ORCH_PRESET_MODES);

function activeAvatar(c = ctx()) {
    if (!c || c.groupId) return '';
    return String(getCurrentAvatar(c) || '').trim();
}

function presetDisplayName(name) {
    const value = String(name || '').trim();
    const match = /^Default\b\s*(.*)$/i.exec(value);
    if (!match) return value;
    const rest = match[1];
    if (!rest) return i18n('Default profile');
    const inner = /^\((.*)\)$/.exec(rest);
    return inner ? i18nFormat('Default profile (${0})', inner[1]) : i18nFormat('Default profile ${0}', rest);
}

function parseActivePresetPath(path) {
    const prefix = 'activePresetIds.';
    if (!String(path || '').startsWith(prefix)) return '';
    const mode = String(path).slice(prefix.length);
    return PRESET_MODE_SET.has(mode) ? mode : '';
}

function parseScopedPresetValue(raw) {
    const str = String(raw ?? '');
    if (str.startsWith('character:')) {
        return { scope: 'character', presetId: str.slice('character:'.length) };
    }
    if (str.startsWith('global:')) {
        return { scope: 'global', presetId: str.slice('global:'.length) };
    }
    return { scope: 'global', presetId: str };
}

async function persistCardActivePresetSlot(c, avatar, mode, presetId) {
    const charIndex = getCharacterIndexByAvatar(c, avatar);
    if (charIndex < 0) return false;
    const api = c?.getExtensionApi?.(MODULE_NAME);
    const applySlot = (current) => {
        const next = current && typeof current === 'object' ? structuredClone(current) : {};
        next.activePresetIds = { ...(next.activePresetIds || {}), [mode]: presetId };
        return next;
    };
    if (typeof api?.persistOrchestratorCharacterExtension === 'function') {
        return api.persistOrchestratorCharacterExtension(c, charIndex, applySlot);
    }
    if (typeof c?.writeExtensionField !== 'function') {
        return true;
    }
    const char = c.characters?.[charIndex];
    const current = char?.data?.extensions?.[MODULE_NAME];
    const ok = await c.writeExtensionField(charIndex, MODULE_NAME, applySlot(current));
    return ok !== false;
}

function readActivePresetOptionValue(mode) {
    const root = settingsRoot();
    if (!root) return '';
    const c = ctx();
    getActivePreset(root, mode, { scope: 'global', context: c });
    const avatar = activeAvatar(c);
    if (avatar) {
        const runtimeScope = getRuntimePresetScope(c, avatar, mode);
        const cardEntries = listPresets(root, mode, { scope: 'character', context: c, avatar });
        if (cardEntries.length > 0) {
            if (runtimeScope === 'character') {
                const cardId = getCharacterActivePresetId(c, avatar, mode);
                if (cardId) return `character:${cardId}`;
            }
            const globalId = getActivePresetId(root, mode, { scope: 'global', context: c });
            return globalId ? `global:${globalId}` : '';
        }
    }
    return getActivePresetId(root, mode, { scope: 'global', context: c });
}

/** The store the orchestrator hands to its settings declaration. */
export const orchestratorSettingsStore = Object.freeze({
    get: (path) => {
        const presetMode = parseActivePresetPath(path);
        if (presetMode) return readActivePresetOptionValue(presetMode);
        return objectStore.get(path);
    },
    async set(path, value) {
        const presetMode = parseActivePresetPath(path);
        if (presetMode) {
            const root = settingsRoot();
            if (!root) return;
            const c = ctx();
            getActivePreset(root, presetMode, { scope: 'global', context: c });
            const avatar = activeAvatar(c);
            const { scope, presetId } = parseScopedPresetValue(value);
            if (scope === 'character') {
                if (!avatar || !getPreset(root, presetMode, 'character', presetId, { context: c, avatar })) {
                    throw new Error(i18n('Preset no longer exists — refreshing the list.'));
                }
                const prevCardId = getCharacterActivePresetId(c, avatar, presetMode);
                if (!setActivePresetId(root, presetMode, 'character', presetId, { context: c, avatar })) {
                    throw new Error(i18n('Preset no longer exists — refreshing the list.'));
                }
                const persisted = await persistCardActivePresetSlot(c, avatar, presetMode, presetId);
                if (!persisted) {
                    setActivePresetId(root, presetMode, 'character', prevCardId, { context: c, avatar });
                    throw new Error(i18n('Failed to persist character override.'));
                }
                notifyOrchSettingsChanged();
                return;
            }
            if (!getPreset(root, presetMode, 'global', presetId, { context: c })) {
                throw new Error(i18n('Preset no longer exists — refreshing the list.'));
            }
            const prevCardId = avatar ? getCharacterActivePresetId(c, avatar, presetMode) : '';
            const prevGlobalId = getActivePresetId(root, presetMode, { scope: 'global', context: c });
            if (prevCardId) {
                setActivePresetId(root, presetMode, 'character', '', { context: c, avatar });
            }
            if (!setActivePresetId(root, presetMode, 'global', presetId, { context: c })) {
                if (prevCardId) setActivePresetId(root, presetMode, 'character', prevCardId, { context: c, avatar });
                throw new Error(i18n('Preset no longer exists — refreshing the list.'));
            }
            if (prevCardId) {
                const persisted = await persistCardActivePresetSlot(c, avatar, presetMode, '');
                if (!persisted) {
                    setActivePresetId(root, presetMode, 'character', prevCardId, { context: c, avatar });
                    setActivePresetId(root, presetMode, 'global', prevGlobalId, { context: c });
                    throw new Error(i18n('Failed to persist character override.'));
                }
            }
            c?.saveSettingsDebounced?.();
            notifyOrchSettingsChanged();
            return;
        }

        const root = settingsRoot();
        const hadEnabled = Boolean(root && Object.hasOwn(root, 'enabled'));
        const prevEnabled = root?.enabled;
        const hadMode = Boolean(root && Object.hasOwn(root, 'executionMode'));
        const prevMode = root?.executionMode;
        const hadSingle = Boolean(root && Object.hasOwn(root, 'singleAgentModeEnabled'));
        const prevSingle = root?.singleAgentModeEnabled;

        objectStore.set(path, value);
        if (path === 'executionMode') {
            objectStore.set('singleAgentModeEnabled', String(value || '') === 'single');
            invalidateSkillInventory();
        }
        notifyOrchSettingsChanged();

        const shouldSyncHandoff = !isCoordinatedOrchHandoffActive() && (
            (path === 'enabled' && !value)
            || (path === 'executionMode' && String(value || '').trim().toLowerCase() !== 'director')
        );
        if (shouldSyncHandoff) {
            try {
                await syncOrchestratorMemoryHandoff(ctx());
            } catch (err) {
                if (root && typeof root === 'object') {
                    if (hadEnabled) root.enabled = prevEnabled;
                    else delete root.enabled;
                    if (hadMode) root.executionMode = prevMode;
                    else delete root.executionMode;
                    if (hadSingle) root.singleAgentModeEnabled = prevSingle;
                    else delete root.singleAgentModeEnabled;
                }
                if (path === 'executionMode') invalidateSkillInventory();
                notifyOrchSettingsChanged();
                throw err;
            }
        }
    },
    subscribe(listener) {
        const off = subscribeOrchSettings(listener);
        const c = ctx();
        const events = [
            c?.eventTypes?.SETTINGS_UPDATED,
            c?.eventTypes?.CHAT_CHANGED,
            c?.eventTypes?.CHARACTER_EDITED,
            c?.eventTypes?.CHARACTER_REPLACED,
        ].filter(Boolean);
        for (const evt of events) c?.eventSource?.on?.(evt, listener);
        return () => {
            off();
            for (const evt of events) c?.eventSource?.removeListener?.(evt, listener);
        };
    },
});

function presetOptions(mode) {
    const root = settingsRoot();
    if (!root) return [];
    const c = ctx();
    getActivePreset(root, mode, { scope: 'global', context: c });
    const globalEntries = listPresets(root, mode, { scope: 'global', context: c });
    const avatar = activeAvatar(c);
    if (avatar) {
        getRuntimePresetScope(c, avatar, mode);
        const cardEntries = listPresets(root, mode, { scope: 'character', context: c, avatar });
        if (cardEntries.length > 0) {
            const cardPrefix = i18n('This character');
            const globalPrefix = i18n('General');
            return [
                ...cardEntries.map(p => ({
                    value: `character:${p.id}`,
                    label: `${cardPrefix} · ${presetDisplayName(p.name || p.id)}`,
                })),
                ...globalEntries.map(p => ({
                    value: `global:${p.id}`,
                    label: `${globalPrefix} · ${presetDisplayName(p.name || p.id)}`,
                })),
            ];
        }
    }
    return globalEntries.map(p => ({
        value: p.id,
        label: presetDisplayName(p.name || p.id),
    }));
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

function describeStatus(s) {
    if (!s.enabled) return i18n('Off');
    const mode = String(s.executionMode || 'loop');
    const preset = presetOptions(mode).find(o => o.value === s.get(`activePresetIds.${mode}`));
    return preset ? i18nFormat('${0} · ${1}', modeInfo(mode).label, preset.label) : modeInfo(mode).label;
}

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
                    help: T('How the agents run before each reply. The research loop is lightest, while the director team is the most thorough.'),
                },
                ...ORCH_PRESET_MODES.map(mode => ({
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
                {
                    key: 'llmNodePresetName',
                    type: 'preset-ref',
                    label: T('Sub-agent preset'),
                    builtin: (s) => (String(s.executionMode || 'loop') === 'director' ? 'agent-director' : 'plugin-only'),
                },
                { key: 'requestApiPresetName', type: 'connection-profile', label: T('Assistant API preset (Connection profile)'), emptyLabel: () => i18n('Follow Background Helper API') },
                { key: 'requestLlmPresetName', type: 'preset-ref', label: T('Assistant preset'), builtin: 'plugin-only' },
            ],
        },
        {
            id: 'capsule',
            title: T('Guidance injection'),
            collapsed: true,
            visibleWhen: (s) => String(s.executionMode || 'loop') !== 'director',
            help: T('Where the orchestration result (the guidance capsule) is inserted into the main prompt.'),
            fields: [
                { key: 'capsuleInjectPosition', type: 'select', label: T('Injection position'), options: capsulePositions },
                { key: 'capsuleInjectDepth', type: 'number', label: T('Injection depth'), min: 0, max: 10000, visibleWhen: atDepth },
                { key: 'capsuleInjectRole', type: 'select', label: T('Injection role'), options: capsuleRoles, visibleWhen: atDepth },
                { key: 'capsuleCustomInstruction', type: 'textarea', rows: 5, label: T('Guidance instruction') },
                { type: 'button', label: T('Reset to default'), run: ({ store }) => store.set('capsuleCustomInstruction', DEFAULT_CAPSULE_CUSTOM_INSTRUCTION) },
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
                { key: 'toolCallRetryMax', type: 'number', label: T('Tool-call retries'), min: 0 },
                { key: 'rpmLimit', type: 'number', label: T('RPM limit (0 = unlimited)'), min: 0 },
                { key: 'singleAgentSystemPrompt', type: 'textarea', rows: 6, label: T('Single assistant system prompt'), visibleWhen: s => s.executionMode === 'single' },
                { type: 'button', label: T('Reset to default'), visibleWhen: s => s.executionMode === 'single', run: ({ store }) => store.set('singleAgentSystemPrompt', DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT) },
                { key: 'singleAgentUserPromptTemplate', type: 'textarea', rows: 4, label: T('Single assistant user prompt template'), visibleWhen: s => s.executionMode === 'single' },
                { type: 'button', label: T('Reset to default'), visibleWhen: s => s.executionMode === 'single', run: ({ store }) => store.set('singleAgentUserPromptTemplate', DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE) },
                { key: 'requestSystemPrompt', type: 'textarea', rows: 6, label: T('Assistant system prompt') },
                { type: 'button', label: T('Reset to default'), run: ({ store }) => store.set('requestSystemPrompt', getDefaultRequestSystemPrompt()) },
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
        {
            id: 'orch-preset-pack',
            label: T('Preset pack'),
            icon: 'box-archive',
            run: () => {
                const wb = ctx()?.getExtensionApi?.('workbench');
                if (typeof wb?.openPresetPackModal === 'function') {
                    return wb.openPresetPackModal({ kind: 'orchestrator' });
                }
                globalThis.toastr?.info?.(i18n('Workbench is required to open the Preset Pack manager.'));
                return null;
            },
        },
    ],
    quickTiers: ORCHESTRATOR_QUICK_TIERS,
    hooks: {
        aiSlots: ORCH_AI_SLOTS,
        wasConfiguredAtStartup: wasOrchestratorConfiguredAtStartup,
        backup: ORCHESTRATOR_BACKUP_HOOK,
        presetPack: ORCHESTRATOR_PRESET_PACK_HOOK,
        runPanelProducer: (store) => Boolean(store.get('enabled')),
        askSnapshot: (store) => ({
            enabled: Boolean(store.get('enabled')),
            executionMode: String(store.get('executionMode') || ''),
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
