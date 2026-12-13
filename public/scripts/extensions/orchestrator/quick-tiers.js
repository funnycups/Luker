// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Declarative Workbench Simple-edition adapter (`quickTiers`,
// `wasOrchestratorConfiguredAtStartup`) and centralized bidirectional Memory
// Graph handoff synchronization (`syncOrchestratorMemoryHandoff`).

import {
    getCharacterActivePresetId,
    getCharacterDisplayNameByAvatar,
    getCharacterExtensionDataByAvatar,
    getCharacterSavedExecutionModeByAvatar,
    hasCharacterDedicatedOrchestratorConfig,
    normalizeExecutionMode,
} from './character-overrides.js';
import {
    ORCH_EXECUTION_MODES,
    ORCH_EXECUTION_MODE_DIRECTOR,
    ORCH_EXECUTION_MODE_LOOP,
    ORCH_EXECUTION_MODE_SINGLE,
    createFactoryPresetForMode,
} from './defaults.js';
import { i18n, i18nFormat } from './i18n.js';
import { listSeparator, modeInfo } from './lens/i18n.js';
import {
    detectMemoryGraphDirectorConflict,
    handoffMemoryGraphToOrchestration,
    profileHasDirectorMemorySubagents,
} from './lens/views/conflict-guard.js';
import { ensureFactoryPreset, getActivePreset } from './preset-library.js';
import { syncOrchestratorMemoryHandoff } from './memory-handoff.js';
import { notifyOrchSettingsChanged } from './settings-events.js';
import { invalidateSkillInventory } from './skill-resolution.js';

const MODULE_NAME = 'orchestrator';
const FACTORY_PRESET_IDS = new Set(['default', 'default-full']);
const AI_ROUTING_KEYS = ['llmNodeApiPresetName', 'llmNodePresetName', 'requestApiPresetName', 'requestLlmPresetName'];

const ctx = () => globalThis.Luker?.getContext?.() || null;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

let coordinatedHandoffDepth = 0;

/** Whether a coordinated quickTiers transaction currently owns Memory Graph handoff. */
export function isCoordinatedOrchHandoffActive() {
    return coordinatedHandoffDepth > 0;
}

async function withCoordinatedHandoff(fn) {
    coordinatedHandoffDepth++;
    try {
        return await fn();
    } finally {
        coordinatedHandoffDepth--;
    }
}

function getSettings(liveCtx = ctx()) {
    const raw = liveCtx?.extensionSettings?.[MODULE_NAME];
    return isObj(raw) ? raw : null;
}

function ensureSettingsRoot(liveCtx = ctx()) {
    if (!liveCtx || typeof liveCtx !== 'object') {
        throw new Error('Orchestrator context is unavailable.');
    }
    if (!liveCtx.extensionSettings) {
        liveCtx.extensionSettings = {};
    }
    if (!isObj(liveCtx.extensionSettings[MODULE_NAME])) {
        liveCtx.extensionSettings[MODULE_NAME] = {};
    }
    return liveCtx.extensionSettings[MODULE_NAME];
}

function getMemoryGraphApi(liveCtx = ctx()) {
    return liveCtx?.getExtensionApi?.('memory-graph') || null;
}

async function persistOrchestratorSettings(liveCtx = ctx()) {
    const c = liveCtx || ctx();
    if (typeof c?.saveSettings === 'function') {
        const outcome = await c.saveSettings();
        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
        }
        return outcome;
    }
    c?.saveSettingsDebounced?.();
    return undefined;
}

function activeAvatar(liveCtx = ctx()) {
    if (!liveCtx || liveCtx.groupId) return '';
    return String(liveCtx.characters?.[liveCtx.characterId]?.avatar || '').trim();
}

function captureOrchRollbackSnapshot(settings) {
    if (!isObj(settings)) return null;
    const hasActiveIds = Object.hasOwn(settings, 'activePresetIds') && isObj(settings.activePresetIds);
    const hasDirectorActive = Boolean(hasActiveIds && Object.hasOwn(settings.activePresetIds, 'director'));
    const hasLibraries = Object.hasOwn(settings, 'presetLibraries') && isObj(settings.presetLibraries);
    const hasDirectorLib = Boolean(hasLibraries && Object.hasOwn(settings.presetLibraries, 'director'));
    return {
        hadEnabled: Object.hasOwn(settings, 'enabled'),
        enabled: settings.enabled,
        hadExecutionMode: Object.hasOwn(settings, 'executionMode'),
        executionMode: settings.executionMode,
        hadSingleAgentModeEnabled: Object.hasOwn(settings, 'singleAgentModeEnabled'),
        singleAgentModeEnabled: settings.singleAgentModeEnabled,
        hadActivePresetIds: Object.hasOwn(settings, 'activePresetIds'),
        hadDirectorActive: hasDirectorActive,
        directorActive: hasDirectorActive ? settings.activePresetIds.director : undefined,
        hadPresetLibraries: Object.hasOwn(settings, 'presetLibraries'),
        hadDirectorLib: hasDirectorLib,
        directorLib: hasDirectorLib ? structuredClone(settings.presetLibraries.director) : undefined,
    };
}

function restoreOrchRollbackSnapshot(settings, snap) {
    if (!isObj(settings) || !snap) return;
    if (snap.hadEnabled) settings.enabled = snap.enabled;
    else delete settings.enabled;

    if (snap.hadExecutionMode) settings.executionMode = snap.executionMode;
    else delete settings.executionMode;

    if (snap.hadSingleAgentModeEnabled) settings.singleAgentModeEnabled = snap.singleAgentModeEnabled;
    else delete settings.singleAgentModeEnabled;

    if (snap.hadActivePresetIds) {
        if (isObj(settings.activePresetIds)) {
            if (snap.hadDirectorActive) settings.activePresetIds.director = snap.directorActive;
            else delete settings.activePresetIds.director;
        }
    } else {
        delete settings.activePresetIds;
    }

    if (snap.hadPresetLibraries) {
        if (isObj(settings.presetLibraries)) {
            if (snap.hadDirectorLib) settings.presetLibraries.director = structuredClone(snap.directorLib);
            else delete settings.presetLibraries.director;
        }
    } else {
        delete settings.presetLibraries;
    }
}

async function selectDirectorFactoryPreset(settings, targetId, store, liveCtx) {
    if (!isObj(settings.presetLibraries)) settings.presetLibraries = {};
    if (!isObj(settings.presetLibraries.director)) settings.presetLibraries.director = {};
    if (!isObj(settings.activePresetIds)) settings.activePresetIds = {};

    const currentId = String(
        (typeof store?.get === 'function' ? store.get('activePresetIds.director') : settings.activePresetIds.director) || '',
    ).trim();

    if (currentId && !FACTORY_PRESET_IDS.has(currentId)) {
        return;
    }

    if (Object.keys(settings.presetLibraries.director).length === 0) {
        getActivePreset(settings, ORCH_EXECUTION_MODE_DIRECTOR, { scope: 'global', context: liveCtx });
    }
    ensureFactoryPreset(settings, ORCH_EXECUTION_MODE_DIRECTOR, targetId);

    if (settings.presetLibraries.director[targetId]) {
        if (typeof store?.set === 'function') {
            await store.set('activePresetIds.director', targetId);
        } else {
            settings.activePresetIds.director = targetId;
        }
    }
}

function resolveDirectorProfileReadOnly(settings, liveCtx, mgEnabled) {
    const avatar = activeAvatar(liveCtx);
    if (avatar) {
        const ext = getCharacterExtensionDataByAvatar(liveCtx, avatar);
        const cardId = String(ext?.activePresetIds?.director || '').trim();
        const cardProfile = cardId ? ext?.presetLibraries?.director?.[cardId] : null;
        if (isObj(cardProfile)) return cardProfile;
    }

    const activeId = String(settings?.activePresetIds?.director || '').trim();
    const lib = settings?.presetLibraries?.director;
    if (isObj(lib)) {
        if (activeId && isObj(lib[activeId])) return lib[activeId];
        const firstKey = Object.keys(lib)[0];
        if (!activeId && firstKey && isObj(lib[firstKey])) return lib[firstKey];
    }

    const factory = createFactoryPresetForMode(ORCH_EXECUTION_MODE_DIRECTOR);
    if (Array.isArray(factory)) {
        if (activeId) {
            const match = factory.find(item => item?.id === activeId);
            if (match) return match;
        }
        const preferred = mgEnabled ? 'default-full' : 'default';
        return factory.find(item => item?.id === preferred) || factory[0] || null;
    }
    return factory || null;
}

export { syncOrchestratorMemoryHandoff };

async function applyOrchestratorTier(store, {
    targetEnabled,
    targetMode = null,
    targetDirectorPresetId = null,
    targetManagedByOrch = null,
}) {
    const c = ctx();
    const settings = ensureSettingsRoot(c);
    const mgApi = getMemoryGraphApi(c);

    if (targetManagedByOrch === true && typeof mgApi?.setManagedByOrchestration !== 'function') {
        throw new Error(i18n('Memory Graph extension API is unavailable.'));
    }

    const snap = captureOrchRollbackSnapshot(settings);
    let orchSaved = false;

    return await withCoordinatedHandoff(async () => {
        try {
            if (targetDirectorPresetId) {
                await selectDirectorFactoryPreset(settings, targetDirectorPresetId, store, c);
            }
            if (targetMode !== null) {
                if (typeof store?.set === 'function') {
                    await store.set('executionMode', targetMode);
                } else {
                    settings.executionMode = targetMode;
                    settings.singleAgentModeEnabled = targetMode === ORCH_EXECUTION_MODE_SINGLE;
                    invalidateSkillInventory();
                }
            }
            if (typeof store?.set === 'function') {
                await store.set('enabled', Boolean(targetEnabled));
            } else {
                settings.enabled = Boolean(targetEnabled);
            }

            await persistOrchestratorSettings(c);
            orchSaved = true;

            if (targetManagedByOrch === true) {
                const res = await mgApi.setManagedByOrchestration(true, { ensureEnabled: true });
                if (res && typeof res === 'object' && res.ok === false) {
                    throw new Error(i18n('Failed to hand off Memory Graph to Orchestration.'));
                }
            } else if (targetManagedByOrch === false && mgApi?.isManagedByOrchestration?.()) {
                const res = await mgApi.setManagedByOrchestration(false);
                if (res && typeof res === 'object' && res.ok === false) {
                    throw new Error(i18n('Failed to release Memory Graph orchestration management.'));
                }
            }

            notifyOrchSettingsChanged();
        } catch (err) {
            restoreOrchRollbackSnapshot(settings, snap);
            invalidateSkillInventory();
            notifyOrchSettingsChanged();
            if (orchSaved) {
                await persistOrchestratorSettings(c).catch((rollbackErr) => {
                    console.error('[orchestrator/quick-tiers] Failed to persist rollback state:', rollbackErr);
                });
            }
            throw err;
        }
    });
}

function readExplicitPinnedCardMode(ext) {
    const raw = String(ext?.override?.mode || '').trim().toLowerCase();
    return ORCH_EXECUTION_MODES.includes(raw) ? raw : '';
}

/**
 * Whether the user had already configured Orchestrator before onboarding ran.
 * Returns `false` on fresh/factory defaults.
 */
export function wasOrchestratorConfiguredAtStartup() {
    const c = ctx();
    const settings = getSettings(c);
    if (settings) {
        if (settings.enabled === true || settings.singleAgentModeEnabled === true) {
            return true;
        }
        if (settings.executionMode !== undefined && settings.executionMode !== null && String(settings.executionMode).trim() !== '') {
            if (normalizeExecutionMode(settings.executionMode) !== ORCH_EXECUTION_MODE_LOOP) {
                return true;
            }
        }
        for (const key of AI_ROUTING_KEYS) {
            if (String(settings[key] || '').trim()) return true;
        }
        if (isObj(settings.chatOverrides) && Object.keys(settings.chatOverrides).length > 0) {
            return true;
        }
        if (isObj(settings.activePresetIds)) {
            for (const val of Object.values(settings.activePresetIds)) {
                const id = String(val || '').trim();
                if (id && !FACTORY_PRESET_IDS.has(id)) return true;
            }
        }
        if (isObj(settings.presetLibraries)) {
            for (const lib of Object.values(settings.presetLibraries)) {
                if (!isObj(lib)) continue;
                for (const id of Object.keys(lib)) {
                    if (!FACTORY_PRESET_IDS.has(id)) return true;
                }
            }
        }
    }
    const avatar = activeAvatar(c);
    if (avatar) {
        if (hasCharacterDedicatedOrchestratorConfig(c, avatar)) return true;
        if (readExplicitPinnedCardMode(getCharacterExtensionDataByAvatar(c, avatar))) return true;
    }
    return false;
}

const TIER_SPECS = Object.freeze({
    off: {
        label: () => i18n('Off'),
        status: () => i18n('Off'),
        apply: (store) => applyOrchestratorTier(store, {
            targetEnabled: false,
            targetManagedByOrch: false,
        }),
    },
    'light-guide': {
        label: () => i18n('Light guide'),
        status: () => i18n('Light guide'),
        apply: (store) => applyOrchestratorTier(store, {
            targetEnabled: true,
            targetMode: ORCH_EXECUTION_MODE_LOOP,
            targetManagedByOrch: false,
        }),
    },
    'director-standard': {
        label: () => i18n('Director (Standard)'),
        status: () => i18n('Director (Standard)'),
        apply: (store) => applyOrchestratorTier(store, {
            targetEnabled: true,
            targetMode: ORCH_EXECUTION_MODE_DIRECTOR,
            targetDirectorPresetId: 'default',
            targetManagedByOrch: false,
        }),
    },
    'director-memory': {
        label: () => i18n('Director + Memory'),
        status: () => i18n('Director + Memory'),
        requires: ['memory-graph'],
        apply: (store) => applyOrchestratorTier(store, {
            targetEnabled: true,
            targetMode: ORCH_EXECUTION_MODE_DIRECTOR,
            targetDirectorPresetId: 'default-full',
            targetManagedByOrch: true,
        }),
    },
});

function detectTier(store) {
    const c = ctx();
    const settings = getSettings(c);
    const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
    if (!enabled) return 'off';

    const rawMode = store ? store.get('executionMode') : settings?.executionMode;
    const mode = normalizeExecutionMode(rawMode || ORCH_EXECUTION_MODE_LOOP);
    const mgApi = getMemoryGraphApi(c);
    const mgManaged = Boolean(mgApi?.isManagedByOrchestration?.());

    if (mode === ORCH_EXECUTION_MODE_LOOP) {
        return mgManaged ? '' : 'light-guide';
    }
    if (mode !== ORCH_EXECUTION_MODE_DIRECTOR) {
        return '';
    }

    const mgEnabled = Boolean(mgApi?.isEnabled?.());
    const activeId = String((store ? store.get('activePresetIds.director') : settings?.activePresetIds?.director) || '').trim();
    const activeProfile = resolveDirectorProfileReadOnly(settings, c, mgEnabled);
    const hasMemSubagents = profileHasDirectorMemorySubagents(mode, activeProfile);

    if (mgManaged) {
        if (!mgEnabled || activeId === 'default') return '';
        return 'director-memory';
    }
    if (hasMemSubagents) {
        return '';
    }
    return 'director-standard';
}

/** Declarative `quickTiers` adapter attached to `ORCHESTRATOR_SETTINGS_DEF`. */
export const ORCHESTRATOR_QUICK_TIERS = Object.freeze({
    label: () => i18n('Orchestration'),
    offTier: 'off',
    help: () => i18n('Multi-step story direction and plot guidance before replies'),
    openLabel: () => i18n('Open Orchestration'),
    tiers: Object.entries(TIER_SPECS).map(([id, spec]) => ({ id, ...spec })),
    detect: detectTier,
    describe(store) {
        const c = ctx();
        const settings = getSettings(c);
        const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
        if (!enabled) return i18n('Off');

        const tierId = detectTier(store);
        if (tierId && TIER_SPECS[tierId]) {
            return TIER_SPECS[tierId].status();
        }

        const rawMode = store ? store.get('executionMode') : settings?.executionMode;
        const mode = normalizeExecutionMode(rawMode || ORCH_EXECUTION_MODE_LOOP);
        const mgApi = getMemoryGraphApi(c);
        if (mode === ORCH_EXECUTION_MODE_DIRECTOR) {
            const activeProfile = resolveDirectorProfileReadOnly(settings, c, Boolean(mgApi?.isEnabled?.()));
            const conflict = detectMemoryGraphDirectorConflict({ ctx: c, mode, profile: activeProfile });
            if (conflict.hasConflict) {
                return i18n('Custom · Memory conflict');
            }
        }
        const activeId = String((store ? store.get(`activePresetIds.${mode}`) : settings?.activePresetIds?.[mode]) || '').trim();
        const presetName = String(settings?.presetLibraries?.[mode]?.[activeId]?.name || '').trim();
        return presetName ? i18nFormat('${0} · ${1}', modeInfo(mode).label, presetName) : modeInfo(mode).label;
    },
    capture(store) {
        const settings = getSettings(ctx()) || {};
        const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings.enabled);
        const executionMode = String((store ? store.get('executionMode') : settings.executionMode) || ORCH_EXECUTION_MODE_LOOP);
        const singleAgentModeEnabled = store
            ? Boolean(store.get('singleAgentModeEnabled'))
            : Boolean(settings.singleAgentModeEnabled);
        const hasDirectorActiveId = isObj(settings.activePresetIds) && Object.hasOwn(settings.activePresetIds, 'director');
        const activeDirectorPresetId = hasDirectorActiveId
            ? String(settings.activePresetIds.director ?? '')
            : undefined;
        return {
            enabled,
            executionMode,
            singleAgentModeEnabled,
            activeDirectorPresetId,
        };
    },
    async restore(store, patch) {
        if (!isObj(patch)) return;
        const c = ctx();
        const settings = ensureSettingsRoot(c);
        const snap = captureOrchRollbackSnapshot(settings);
        let orchSaved = false;

        await withCoordinatedHandoff(async () => {
            try {
                if (Object.hasOwn(patch, 'activeDirectorPresetId')) {
                    if (patch.activeDirectorPresetId === undefined) {
                        if (isObj(settings.activePresetIds)) {
                            delete settings.activePresetIds.director;
                        }
                    } else {
                        const targetId = String(patch.activeDirectorPresetId || '');
                        if (!isObj(settings.activePresetIds)) settings.activePresetIds = {};
                        if (FACTORY_PRESET_IDS.has(targetId)) {
                            ensureFactoryPreset(settings, ORCH_EXECUTION_MODE_DIRECTOR, targetId);
                        }
                        if (typeof store?.set === 'function') {
                            await store.set('activePresetIds.director', targetId);
                        } else {
                            settings.activePresetIds.director = targetId;
                        }
                    }
                }

                if (Object.hasOwn(patch, 'executionMode')) {
                    if (patch.executionMode === undefined) {
                        delete settings.executionMode;
                        if (!Object.hasOwn(patch, 'singleAgentModeEnabled')) {
                            settings.singleAgentModeEnabled = false;
                        }
                        invalidateSkillInventory();
                    } else {
                        const mode = String(patch.executionMode || ORCH_EXECUTION_MODE_LOOP);
                        if (typeof store?.set === 'function') {
                            await store.set('executionMode', mode);
                        } else {
                            settings.executionMode = mode;
                            settings.singleAgentModeEnabled = mode === ORCH_EXECUTION_MODE_SINGLE;
                            invalidateSkillInventory();
                        }
                    }
                }

                if (Object.hasOwn(patch, 'singleAgentModeEnabled')) {
                    if (patch.singleAgentModeEnabled === undefined) {
                        delete settings.singleAgentModeEnabled;
                    } else if (typeof store?.set === 'function') {
                        await store.set('singleAgentModeEnabled', Boolean(patch.singleAgentModeEnabled));
                    } else {
                        settings.singleAgentModeEnabled = Boolean(patch.singleAgentModeEnabled);
                    }
                }

                if (Object.hasOwn(patch, 'enabled')) {
                    if (patch.enabled === undefined) {
                        delete settings.enabled;
                    } else if (typeof store?.set === 'function') {
                        await store.set('enabled', Boolean(patch.enabled));
                    } else {
                        settings.enabled = Boolean(patch.enabled);
                    }
                }

                notifyOrchSettingsChanged();
                await persistOrchestratorSettings(c);
                orchSaved = true;

                await syncOrchestratorMemoryHandoff(c);
            } catch (err) {
                restoreOrchRollbackSnapshot(settings, snap);
                invalidateSkillInventory();
                notifyOrchSettingsChanged();
                if (orchSaved) {
                    await persistOrchestratorSettings(c).catch((rollbackErr) => {
                        console.error('[orchestrator/quick-tiers] Failed to persist rollback state:', rollbackErr);
                    });
                }
                throw err;
            }
        });
    },
    check() {
        const settings = getSettings(ctx());
        if (!settings) {
            return { ok: false, missing: ['orchestrator'] };
        }
        return { ok: true, missing: [] };
    },
    alerts(store) {
        const c = ctx();
        const settings = getSettings(c);
        const enabled = store ? Boolean(store.get('enabled')) : Boolean(settings?.enabled);
        if (!enabled) return [];

        const rawMode = store ? store.get('executionMode') : settings?.executionMode;
        const mode = normalizeExecutionMode(rawMode || ORCH_EXECUTION_MODE_LOOP);
        const mgApi = getMemoryGraphApi(c);
        const out = [];

        if (mode === ORCH_EXECUTION_MODE_DIRECTOR) {
            const activeProfile = resolveDirectorProfileReadOnly(settings, c, Boolean(mgApi?.isEnabled?.()));
            const conflict = detectMemoryGraphDirectorConflict({ ctx: c, mode, profile: activeProfile });
            if (conflict.hasConflict) {
                out.push({
                    id: 'memory-graph-director-conflict',
                    tone: 'warn',
                    text: () => i18nFormat(
                        'Memory Graph currently has ${0} enabled while this Director profile runs memory sub-agents. Running both doubles token usage and causes duplicate extractions or recalls.',
                        conflict.activeItems.join(listSeparator()),
                    ),
                    action: typeof mgApi?.setManagedByOrchestration === 'function'
                        ? {
                            label: () => i18n('Hand off to Orchestration'),
                            run: () => handoffMemoryGraphToOrchestration({ ctx: ctx(), throwOnError: true }),
                        }
                        : undefined,
                });
            }
        }

        const avatar = activeAvatar(c);
        if (avatar) {
            const ext = getCharacterExtensionDataByAvatar(c, avatar);
            const explicitPinnedMode = readExplicitPinnedCardMode(ext);
            const savedCardMode = getCharacterSavedExecutionModeByAvatar(c, avatar);
            const pinnedMode = explicitPinnedMode || savedCardMode;
            const charName = getCharacterDisplayNameByAvatar(c, avatar);

            if (pinnedMode && pinnedMode !== mode) {
                out.push({
                    id: 'character-pinned-mode',
                    tone: 'warn',
                    text: () => i18nFormat(
                        'Character "${0}" pins "${1}" mode while global orchestration is "${2}". Adjust or clear the card override in Orchestration if you want to switch.',
                        charName,
                        modeInfo(pinnedMode).label,
                        modeInfo(mode).label,
                    ),
                    action: {
                        label: () => i18n('Use card mode'),
                        run: async () => {
                            if (typeof store?.set === 'function') {
                                await store.set('executionMode', pinnedMode);
                            } else {
                                ensureSettingsRoot(ctx()).executionMode = pinnedMode;
                                invalidateSkillInventory();
                                notifyOrchSettingsChanged();
                                await syncOrchestratorMemoryHandoff(ctx());
                            }
                            await persistOrchestratorSettings(ctx());
                        },
                    },
                });
            } else if (getCharacterActivePresetId(c, avatar, mode)) {
                out.push({
                    id: 'character-active-override',
                    tone: 'warn',
                    text: () => i18nFormat(
                        'Character "${0}" uses its own orchestration preset override for "${1}".',
                        charName,
                        modeInfo(mode).label,
                    ),
                });
            }
        }

        return out;
    },
});
