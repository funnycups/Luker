// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
// Implementation source: Toolify: Empower any LLM with function calling capabilities. (https://github.com/funnycups/Toolify)

const __ctx = Luker.getContext();
const extension_prompt_roles = __ctx.constants.promptRoles;
const saveSettingsDebounced = __ctx.saveSettingsDebounced;
const extension_settings = __ctx.extensionSettings;
const getContext = Luker.getContext;
const registerExtensionApi = __ctx.registerExtensionApi;
import {
    buildLastUserAnchor,
    compactStageOutputs,
    normalizeNodeOutputForSnapshot,
} from './anchors.js';
import { i18n, i18nFormat } from './i18n.js';
import { initializePromptDefaults, requireStoredPrompt } from '../../lib/prompt-values.js';
import { migrateLegacyPluginIterationAi } from '../../lens-shared/model/workbench-ai-migration.js';
import { ensureStyles } from './styles.js';
import {
    CAPSULE_INJECT_POSITION_SCHEMA_VERSION,
    DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT,
    DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE,
    ORCH_ALLOWED_GENERATION_TYPES,
    ORCH_EXECUTION_MODE_AGENDA,
    ORCH_EXECUTION_MODE_DIRECTOR,
    ORCH_EXECUTION_MODE_LOOP,
    ORCH_EXECUTION_MODE_SINGLE,
    ORCH_EXECUTION_MODE_SPEC,
    createDefaultDirectorProfile,
    sanitizeDirectorProfile,
    defaultLoopProfile,
    defaultSettings,
} from './defaults.js';
import {
    isAbortError,
    isAbortSignalLike,
    linkAbortSignals,
    throwIfAborted,
} from './abort-utils.js';
import {
    cloneDefault,
    sanitizeSpec,
} from './spec-schema.js';
import {
    applyProfileWorldInfoFilter,
    buildActivatedEntryKeysFromPayload,
} from './lorebook-filter.js';
import {
    clearCapsulePrompt,
    injectCapsuleToPayload,
    migrateLegacyCapsuleInjectPosition,
    normalizeCapsuleInjectPosition,
} from './capsule-injection.js';
import { DIRECTOR_PURE_PRESET_BODY } from './pure-preset-body.js';
import { createChatChangeGuard } from './chat-change-guard.js';
import {
    clearCurrentRun,
    finishRun,
    getCurrentRun,
    startRun,
} from './run-state/store.js';

// Local no-op stubs for the legacy runtime-trace API. The trace module
// was deleted when the run-panel store became the source of truth for
// run progress, and each runner now writes through RunStateStore directly.
// These stubs let main.js continue to compile while downstream code
// paths (reuse-snapshot finalize, simulation review export) still pass
// the legacy trace shape around. Wholesale removal of the stubs is
// deferred until the iter-studio simulation review either reads from
// RunStateStore directly or accepts a richer per-mode payload.
const clearLatestOrchestrationRuntimeTrace = () => {};
const createOrchestrationRuntimeTrace = () => ({ director: null, finalMessage: '', finalReasoning: '' });
const finalizeOrchestrationRuntimeTrace = () => {};
const getLatestOrchestrationRuntimeTrace = () => null;
import {
    canReuseLatestOrchestrationSnapshot,
    clearCacheForChatChange,
    getActiveSnapshot,
    getChatKey,
    getChatOverrideKey,
    getCurrentAvatar,
    getLatestOrchestrationEntry,
    getLoadedOrchestrationHistoryAnchors,
    loadOrchestratorChatState,
    persistEditedSnapshotToFloorState,
    refreshActiveSnapshotFromCache,
    refreshOrchestratorStateAfterStructuralEvent,
    setActiveSnapshot,
    storeCompletedOrchestrationSnapshot,
} from './snapshot-cache.js';
import {
    sanitizeConnectionProfileName,
} from './agent-resolution.js';
import {
    applyCharacterExecutionModeForAvatar,
    getCharacterActivePresetId,
    getCharacterExtensionDataByAvatar,
    getCharacterIndexByAvatar,
    getCharacterSavedExecutionModeByAvatar,
    getExecutionMode,
    getRuntimePresetScope,
    hasCharacterDedicatedOrchestratorConfig,
    normalizeExecutionMode,
} from './character-overrides.js';
import { escapeHtml } from '../../lib/html-escape.js';
import { registerOrchestratorCardBindingSlot } from './card-binding-slot.js';
import { normalizeToolCallRetryMax } from '../../lib/iter-tool-calling.js';
import {
    sanitizePresetMap,
} from './editable-spec.js';
import {
    sanitizeAgendaWorkingProfile,
} from './agenda-profile.js';
import { createContentPayloadCache } from './director-content-payload.js';
import {
    registerOrchestrationTool,
    unregisterOrchestrationTool,
    listExtensionTools,
    bridgeSillyTavernTool,
    unbridgeSillyTavernTool,
    listAvailableSillyTavernTools,
    rehydrateBridgedSillyTavernTools,
} from './register-custom-tool.js';
import { invalidateSkillInventory } from './skill-resolution.js';
import { registerSkillOrchestrationTools } from './skill-orchestration-tools.js';
import {
    reviewIncomingCustomTools,
    reviewPreRunCardCustomTools,
} from './character-import-tools-review.js';
import {
    enforceCardCustomToolsGateBeforeRun,
    reviewImportedCardCustomToolsFlow,
} from './card-import-custom-tools.js';
import {
    renameCardCustomToolsAllowance,
    revokeCardCustomToolsAllowance,
    sanitizeAllowedCardCustomToolsList,
} from './custom-tools-trust.js';
const skillsApi = __ctx.skills;
import { openSkillManagerPanel } from '../../skills/skill-manager-panel.js';
import { maybeAttachSkillsToOrchPresetExport } from '../../skills/embed-export-hook.js';
import {
    sanitizeLoopProfile,
} from './persistence.js';
import {
    ensureFactoryPreset,
    getActivePreset,
    migrateGlobalLegacyToLibraries,
    setMigrationPersistHook,
} from './preset-library.js';
import {
    computeActiveOrchPresetScope,
    syncChatOverridesFieldReference,
    syncLegacyOverrideFieldReference,
    syncLibraryFieldReference,
} from './preset-lifecycle-hooks.js';
import { subscribeBindingLifecycle, syncNamedBindings } from '../../lib/binding-lifecycle.js';
import {
    refreshUiStateFromHost,
    reloadPresetDraft,
    syncCharacterEditorWithActiveAvatar,
} from './editor-state.js';
import { ORCH_PRESET_MODES } from './preset-modes.js';
import {
    persistOrchestratorCharacterExtension,
    setCharacterActivePresetForSavedMode,
} from './editor-persist.js';
import { collectResolvedSkillsForOrchPreset } from './collect-active-skills.js';
import { getWorkbenchApi } from '../../lens-shared/workbench-api.js';
import { ORCH_CONFIG_CHANGED_EVENT, notifyOrchSettingsChanged } from './settings-events.js';

const MODULE_NAME = 'orchestrator';
const UI_BLOCK_ID = 'orchestrator_settings';
const ORCH_RESULT_EVENT = 'luker.orchestrator.result';

export function getSettings() {
    return extension_settings[MODULE_NAME];
}

// Expose the orchestrator custom-tool API surface to other extensions via
// `getContext().getExtensionApi('orchestrator')`. Matches the three-layer
// exposure contract documented in register-custom-tool.js: ES-module import
// (Layer 1), getExtensionApi (Layer 2), and ctx (Layer 3) all resolve to the
// same function references.
registerExtensionApi(MODULE_NAME, {
    registerOrchestrationTool,
    unregisterOrchestrationTool,
    listExtensionTools,
    bridgeSillyTavernTool,
    unbridgeSillyTavernTool,
    listAvailableSillyTavernTools,
    // Per-character preset accessors (character-overrides.js). Plugins
    // that want to read a character's orchestration preset state or pin
    // its saved execution mode go through this surface — direct
    // ES-module import from a sibling plugin is forbidden by the
    // plugin↔plugin boundary rule.
    getRuntimePresetScope,
    getCharacterActivePresetId,
    getCharacterIndexByAvatar,
    getCharacterExtensionDataByAvatar,
    getCharacterSavedExecutionModeByAvatar,
    getSettings,
    applyCharacterExecutionModeForAvatar: (context, settings, avatar, opts) => (
        applyCharacterExecutionModeForAvatar(context, settings ?? getSettings(), avatar, opts)
    ),
    // Card preset switch for the saved execution mode: validates the id
    // against the card library, persists the card, realigns the mode.
    setCharacterActivePresetForSavedMode: async (context, settings, avatar, presetId) => {
        const result = await setCharacterActivePresetForSavedMode(context, settings ?? getSettings(), avatar, presetId);
        if (result.ok) ensureUi();
        return result;
    },
    // Character-card extension write path (editor-persist.js). Pair with
    // the override accessors above when persisting an override edited by
    // a sibling plugin.
    persistOrchestratorCharacterExtension: async (...args) => {
        const ok = await persistOrchestratorCharacterExtension(...args);
        if (ok) ensureUi();
        return ok;
    },
    // Skill-export bridge: walks a portable orchestrator payload's agent
    // surface and returns the union of skills any agent in the preset
    // can see, grouped by source scope. Used by the skills embed-export
    // hook to bundle all "active" skills into an orch-preset export
    // (see `public/scripts/skills/embed-export-hook.js`).
    collectResolvedSkillsForOrchPreset,
    ensureFactoryPreset,
    // Used by Orchestra Lens (the workspace UI).
    openIterationStudio: () => {
        const wb = getWorkbenchApi(getContext());
        if (typeof wb?.open !== 'function') {
            notifyError(i18n('Workbench is unavailable.'));
            return Promise.resolve(null);
        }
        return wb.open({ page: 'ask', ws: 'orch' });
    },
    openSkillManager: () => openOrchestratorSkillManager(),
    loadSkillInventory: ({ force = false } = {}) => loadChipsInventory(force),
    editLastResult: () => editLastOrchestrationResult(getContext()),
    getLastRunSummary: () => buildLatestOrchestrationStateSummary(getContext()),
    reapplyCapsule: () => reapplyLatestCapsuleInjection(getContext()),
    getIterationPromptDefaults: () => ({
        capsuleCustomInstruction: defaultSettings.capsuleCustomInstruction,
    }),
    openRunDock: () => getContext()?.runPanel?.openRunDock?.(),
});
registerOrchestratorCardBindingSlot(__ctx);
// Module-scope cache for the director content payload captured at
// GENERATE_TAKEOVER_DISPATCH. Director's main + sub agents read from this
// to build their taskMessages — single source of truth across the whole
// session. See `director-content-payload.js`.
const directorContentCache = createContentPayloadCache();

const DIRECTOR_TAKEOVER_GEN_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
let orchInFlight = false;
let activeOrchRunAbortController = null;
const chatChangeGuard = createChatChangeGuard();

export function ensureSettings() {
    const existed = Boolean(extension_settings[MODULE_NAME] && typeof extension_settings[MODULE_NAME] === 'object');
    const beforeSerialized = existed ? JSON.stringify(extension_settings[MODULE_NAME]) : null;
    if (!existed) {
        extension_settings[MODULE_NAME] = {};
    }

    // One-shot legacy → preset-library migration. The flag is persisted
    // so the migration is a no-op on subsequent startups; per-mode
    // sanitization for migrated entries happens when each entry is
    // re-read via preset-library's `getActivePreset`. See preset-library.js.
    if (!extension_settings[MODULE_NAME].presetLibrariesMigrationDone) {
        migrateGlobalLegacyToLibraries(extension_settings[MODULE_NAME]);
        extension_settings[MODULE_NAME].presetLibrariesMigrationDone = 1;
    }

    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = cloneDefault(value);
        }
    }
    const hadLegacySingleMode = Boolean(extension_settings[MODULE_NAME].singleAgentModeEnabled);
    extension_settings[MODULE_NAME].executionMode = normalizeExecutionMode(
        extension_settings[MODULE_NAME].executionMode || (hadLegacySingleMode ? ORCH_EXECUTION_MODE_SINGLE : ORCH_EXECUTION_MODE_LOOP),
    );
    extension_settings[MODULE_NAME].singleAgentModeEnabled = extension_settings[MODULE_NAME].executionMode === ORCH_EXECUTION_MODE_SINGLE;
    // Legacy global agenda / spec / loop slots are now owned by
    // `presetLibraries.<mode>.<id>` and sanitized at read time via
    // preset-library. `plainTextFunctionCallMode` and
    // `agendaPlannerPrompt` were always-deleted housekeeping fields the
    // migration doesn't touch — keep the deletes so settings carried over
    // from before the agenda-planner / function-call rework get cleaned.
    delete extension_settings[MODULE_NAME].plainTextFunctionCallMode;
    delete extension_settings[MODULE_NAME].agendaPlannerPrompt;
    extension_settings[MODULE_NAME].llmNodeApiPresetName = sanitizeConnectionProfileName(extension_settings[MODULE_NAME].llmNodeApiPresetName || '');
    if (!String(extension_settings[MODULE_NAME].llmNodePresetName || '').trim()) {
        extension_settings[MODULE_NAME].llmNodePresetName = String(extension_settings[MODULE_NAME].llmNodePromptPresetName || '').trim();
    }
    extension_settings[MODULE_NAME].includeWorldInfoWithPreset = extension_settings[MODULE_NAME].includeWorldInfoWithPreset !== false;
    delete extension_settings[MODULE_NAME].aiSuggestSystemPrompt;
    // Migrate legacy iteration AI keys into Workbench AI settings even when Workbench is disabled.
    const migratedIterationAi = migrateLegacyPluginIterationAi(extension_settings);
    // Drop legacy API selector fields. API routing now comes from connection profile only.
    delete extension_settings[MODULE_NAME].llmNodeApi;
    delete extension_settings[MODULE_NAME].aiSuggestApi;
    delete extension_settings[MODULE_NAME].llmNodeResponseLength;
    delete extension_settings[MODULE_NAME].aiSuggestResponseLength;
    delete extension_settings[MODULE_NAME].llmNodePromptPresetName;
    delete extension_settings[MODULE_NAME].maxCapsuleChars;
    delete extension_settings[MODULE_NAME].saveTarget;
    const hasCapsuleInjectPositionSchemaVersion = Object.prototype.hasOwnProperty.call(
        extension_settings[MODULE_NAME],
        'capsuleInjectPositionSchemaVersion',
    );
    if (!hasCapsuleInjectPositionSchemaVersion) {
        extension_settings[MODULE_NAME].capsuleInjectPosition = migrateLegacyCapsuleInjectPosition(
            extension_settings[MODULE_NAME].capsuleInjectPosition,
        );
    }
    extension_settings[MODULE_NAME].capsuleInjectPosition = normalizeCapsuleInjectPosition(
        extension_settings[MODULE_NAME].capsuleInjectPosition,
    );
    extension_settings[MODULE_NAME].capsuleInjectPositionSchemaVersion = CAPSULE_INJECT_POSITION_SCHEMA_VERSION;
    extension_settings[MODULE_NAME].capsuleInjectDepth = Math.max(
        0,
        Math.floor(Number(extension_settings[MODULE_NAME].capsuleInjectDepth) || 0),
    );
    {
        const role = Number(extension_settings[MODULE_NAME].capsuleInjectRole);
        const allowedRoles = [extension_prompt_roles.SYSTEM, extension_prompt_roles.USER, extension_prompt_roles.ASSISTANT];
        extension_settings[MODULE_NAME].capsuleInjectRole = allowedRoles.includes(role)
            ? role
            : extension_prompt_roles.SYSTEM;
    }
    delete extension_settings[MODULE_NAME].capsuleRenderFormat;
    delete extension_settings[MODULE_NAME].capsuleIncludeRawJson;
    initializePromptDefaults(extension_settings[MODULE_NAME], {
        singleAgentSystemPrompt: DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT,
        singleAgentUserPromptTemplate: DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE,
        capsuleCustomInstruction: defaultSettings.capsuleCustomInstruction,
    });
    extension_settings[MODULE_NAME].toolCallRetryMax = normalizeToolCallRetryMax(
        extension_settings[MODULE_NAME].toolCallRetryMax,
        0,
    );
    extension_settings[MODULE_NAME].rpmLimit = Math.max(
        0,
        Math.floor(Number(extension_settings[MODULE_NAME].rpmLimit) || 0),
    );
    extension_settings[MODULE_NAME].nodeIterationMaxRounds = Math.max(
        1,
        Math.floor(Number(extension_settings[MODULE_NAME].nodeIterationMaxRounds) || 0),
    );
    extension_settings[MODULE_NAME].reviewRerunMaxRounds = Math.max(
        0,
        Math.floor(Number(extension_settings[MODULE_NAME].reviewRerunMaxRounds) || 0),
    );
    if (!extension_settings[MODULE_NAME].chatOverrides || typeof extension_settings[MODULE_NAME].chatOverrides !== 'object') {
        extension_settings[MODULE_NAME].chatOverrides = {};
    }
    extension_settings[MODULE_NAME].allowedCardCustomTools = sanitizeAllowedCardCustomToolsList(
        extension_settings[MODULE_NAME].allowedCardCustomTools,
    );
    return !existed || migratedIterationAi.mutated || JSON.stringify(extension_settings[MODULE_NAME]) !== beforeSerialized;
}

/**
 * Wire the preset-library migration persist hook so that whenever a
 * card's legacy `override.<mode>` payload is migrated into the new
 * preset-library shape on first read, the new shape is written back to
 * the card on disk. Without this, the migration is recomputed on every
 * reload and `customTools[]` / preset bodies keep living under the
 * legacy keys forever even though the runtime now ignores them.
 *
 * Coalesces multiple per-mode migrations on the same card into a single
 * writeExtensionField call via a microtask flush — boot-time path that
 * touches all four modes for the active card writes once, not four
 * times.
 */
function wirePresetLibraryMigrationPersist() {
    const pending = new Set();
    let scheduled = false;
    setMigrationPersistHook((context, avatar /*, mode */) => {
        if (!avatar) {
            saveSettingsDebounced();
            return;
        }
        if (!context) return;
        pending.add(String(avatar));
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(async () => {
            scheduled = false;
            const avatars = [...pending];
            pending.clear();
            for (const a of avatars) {
                try {
                    const idx = getCharacterIndexByAvatar(context, a);
                    if (idx < 0) continue;
                    const ext = getCharacterExtensionDataByAvatar(context, a);
                    if (!ext || typeof ext !== 'object') continue;
                    await context.writeExtensionField(
                        idx,
                        MODULE_NAME,
                        current => (current && typeof current === 'object' ? { ...current } : { ...ext }),
                        { requireSaved: true },
                    );
                } catch (err) {
                    console.error(`[${MODULE_NAME}] failed to persist migrated card settings for ${a}:`, err);
                    toastr.error(`${i18n('Failed to persist migrated orchestrator card settings.')} ${a}: ${err.message}`);
                }
            }
        });
    });
}

/**
 * CHARACTER_IMPORTED listener body. Scans the freshly-imported card for
 * any embedded `customTools[]` (legacy `override.<mode>` shape AND new
 * `presetLibraries.<mode>.<id>` shape), prompts the user with the same
 * review popup the "apply iter-studio session → character" path uses,
 * and persists the user's call back to the card on disk.
 *
 *   - "with"    : leave the tools in place (already on disk verbatim
 *                 from /api/characters/import); no further write needed.
 *   - "without" : strip every `customTools[]` location and write the
 *                 stripped extension blob back through
 *                 persistOrchestratorCharacterExtension.
 *   - "cancel"  : drop the orchestrator extension entirely; the card
 *                 stays imported but its orchestrator profile is gone.
 *
 * No-op when the imported card has no orchestrator data or no embedded
 * tools — the popup is only shown when there is something to review.
 */
async function reviewImportedCardCustomTools(avatar, { previousExt = null } = {}) {
    const target = String(avatar || '').trim();
    if (!target) return;
    ensureSettings();
    try {
        await reviewImportedCardCustomToolsFlow({
            context: getContext(),
            settings: extension_settings[MODULE_NAME],
            avatar: target,
            previousExt,
            reviewTools: (tools) => reviewIncomingCustomTools({ tools, t: i18n }),
            persistExtension: persistOrchestratorCharacterExtension,
            onSettingsChanged: saveSettingsDebounced,
        });
    } catch (err) {
        console.error(`[${MODULE_NAME}] failed to review imported card customTools for ${target}:`, err);
        notifyError(i18nFormat('Failed to load full character card for custom tools review: ${0}', String(err?.message || err)));
    }
}

async function gateCharacterCardCustomToolsBeforeRun(context, profile) {
    ensureSettings();
    const { profile: gatedProfile } = await enforceCardCustomToolsGateBeforeRun({
        context,
        settings: extension_settings[MODULE_NAME],
        profile,
        reviewTools: (tools) => reviewPreRunCardCustomTools({ tools, t: i18n }),
        onSettingsChanged: saveSettingsDebounced,
        onSkippedUnapproved: () => {
            if (typeof toastr !== 'undefined' && typeof toastr?.warning === 'function') {
                toastr.warning(i18n('Skipped unapproved custom tools from this character card.'));
            }
        },
    });
    return gatedProfile;
}

function buildOrchestratorResultEventPayload(context, payload, status, options = {}) {
    const generationType = String(payload?.type || 'normal').trim().toLowerCase() || 'normal';
    const chatKey = String(getChatKey(context) || '');
    const includeSnapshot = Boolean(options.includeSnapshot);
    const activeSnapshot = getActiveSnapshot();
    const snapshot = includeSnapshot && activeSnapshot && typeof activeSnapshot === 'object'
        ? activeSnapshot
        : null;
    const sameChatSnapshot = snapshot && String(snapshot.chatKey || '') === chatKey
        ? snapshot
        : null;
    const entry = sameChatSnapshot ? getLatestOrchestrationEntry(context) : null;

    return {
        module: MODULE_NAME,
        event: ORCH_RESULT_EVENT,
        status: String(status || 'unknown'),
        generationType,
        chatKey,
        at: new Date().toISOString(),
        anchorChatIndex: entry ? entry.anchorChatIndex : -1,
        anchorFloor: Number(entry?.anchorFloor || 0),
        anchorHash: String(sameChatSnapshot?.anchorHash || ''),
        capsuleText: String(entry?.injectedText || ''),
        stageOutputs: sameChatSnapshot && Array.isArray(sameChatSnapshot.stageOutputs)
            ? structuredClone(sameChatSnapshot.stageOutputs)
            : [],
        reviewRerunCount: Number(options.reviewRerunCount || 0),
        reason: String(options.reason || ''),
        note: String(options.note || ''),
        error: String(options.error || ''),
    };
}

async function emitOrchestratorResultEvent(context, payload, status, options = {}) {
    if (!context?.eventSource || typeof context.eventSource.emit !== 'function') {
        return;
    }
    const eventPayload = buildOrchestratorResultEventPayload(context, payload, status, options);
    try {
        await context.eventSource.emit(ORCH_RESULT_EVENT, eventPayload);
    } catch (error) {
        console.warn(`[${MODULE_NAME}] Failed to emit result event`, error);
    }
}

async function editLastOrchestrationResult(context) {
    await loadOrchestratorChatState(context);
    const entry = getLatestOrchestrationEntry(context);
    if (!entry || typeof entry !== 'object') {
        notifyError(i18n('No recent orchestration result available for this chat.'));
        return false;
    }

    const original = getActiveSnapshot();
    const input = await context.callGenericPopup(
        i18n('Edit latest orchestration result text.'),
        context.POPUP_TYPE.INPUT,
        String(entry.injectedText || ''),
        {
            rows: 16,
            wide: true,
            wider: true,
            large: true,
            okButton: i18n('Save'),
            cancelButton: i18n('Cancel'),
        },
    );
    if (typeof input !== 'string') {
        return false;
    }

    const nextText = String(input || '').trim();
    if (!nextText) {
        notifyError(i18n('Orchestration result cannot be empty.'));
        return false;
    }

    const chatKey = getChatKey(context);
    const activeSnapshot = getActiveSnapshot();
    if (!activeSnapshot || typeof activeSnapshot !== 'object') {
        notifyError(i18n('No recent orchestration result available for this chat.'));
        return false;
    }
    if (activeSnapshot !== original || getChatKey(getContext()) !== chatKey || activeSnapshot.chatKey !== chatKey) {
        notifyError(i18n('No recent orchestration result available for this chat.'));
        return false;
    }

    const updatedSnapshot = {
        ...activeSnapshot,
        capsuleText: nextText,
    };
    const persisted = await persistEditedSnapshotToFloorState(context, updatedSnapshot);
    if (!persisted.ok) {
        notifyError(i18nFormat(
            'Failed to persist orchestration snapshot: ${0}',
            persisted.hint || persisted.reason || i18n('reason unknown'),
        ));
        return false;
    }
    if (getActiveSnapshot() === original) {
        setActiveSnapshot(updatedSnapshot);
        clearCapsulePrompt(context);
    }
    notifySuccess(i18n('Saved latest orchestration result.'));
    updateUiStatus(i18n('Saved latest orchestration result.'));
    return true;
}

/**
 * Persist a user-edited or rebuilt active snapshot through the floor-state
 * binding. Re-derives the anchor's chatIndex / swipeId from the live chat
 * so the commit lands at the same (floor, swipeId) as the original
 * orchestration. Returns false when the anchored user message has been
 * deleted or replaced — the caller should treat that as a soft error.
 */

function shouldRunOrchestrationForPayload(payload) {
    if (!payload || typeof payload !== 'object') {
        return false;
    }
    if (payload.dryRun === true) {
        return false;
    }
    const type = String(payload.type || '').trim().toLowerCase();
    if (!ORCH_ALLOWED_GENERATION_TYPES.has(type)) {
        return false;
    }
    return true;
}

function abortActiveOrchestratorRun() {
    if (activeOrchRunAbortController && !activeOrchRunAbortController.signal.aborted) {
        activeOrchRunAbortController.abort();
    }
}

export function getEffectiveProfile(context) {
    const settings = extension_settings[MODULE_NAME];
    const avatar = getCurrentAvatar(context);
    // Global executionMode is the source of truth for which branch runs.
    // `applyCharacterExecutionModeForAvatar` syncs global to the character's
    // saved mode on every avatar change, so picking up the character's branch
    // out of dispatch (instead of from settings) would override the user's
    // explicit mode-selector click after selection.
    const executionMode = getExecutionMode(settings);

    // Single-agent mode does not participate in the preset library —
    // its profile is synthesized from the two settings fields and a
    // fixed one-stage one-node spec. Keep the branch byte-identical
    // to the pre-refactor body.
    if (executionMode === ORCH_EXECUTION_MODE_SINGLE || settings.singleAgentModeEnabled) {
        return {
            source: 'single',
            key: 'single_agent',
            mode: ORCH_EXECUTION_MODE_SINGLE,
            spec: sanitizeSpec({
                stages: [{
                    id: 'single',
                    mode: 'serial',
                    nodes: [{
                        id: 'single_agent',
                        preset: 'single_agent',
                    }],
                }],
            }),
            presets: sanitizePresetMap({
                ...settings.presets,
                single_agent: {
                    systemPrompt: String(settings.singleAgentSystemPrompt ?? ''),
                    userPromptTemplate: String(settings.singleAgentUserPromptTemplate ?? ''),
                },
            }),
        };
    }

    // Single-scope model: the card's active slot decides. Non-empty slot
    // → run the card library; empty → run the global active preset.
    const useCard = getRuntimePresetScope(context, avatar, executionMode) === 'character';
    const scope = useCard ? 'character' : 'global';
    // `getActivePreset` returns `{ok:true, state}` envelope after Task 4.1;
    // `state` is null when no preset is configured (legitimate success).
    // Mode-specific blocks below already tolerate `active == null` via
    // their `|| defaultLoopProfile` / `|| {}` / `|| createDefaultDirectorProfile()`
    // fallbacks, so we just unwrap here.
    const presetResult = getActivePreset(settings, executionMode, { scope, context, avatar });
    const active = presetResult.ok && presetResult.state ? presetResult.state : null;

    const sourceLabel = useCard ? 'character' : 'global';
    const keyLabel = useCard ? avatar : executionMode;

    if (executionMode === ORCH_EXECUTION_MODE_LOOP) {
        const profile = sanitizeLoopProfile(active || defaultLoopProfile);
        return {
            source: sourceLabel,
            key: keyLabel,
            ...profile,
        };
    }
    if (executionMode === ORCH_EXECUTION_MODE_AGENDA) {
        const chatKey = getChatOverrideKey(context);
        const chatOverride = settings.chatOverrides?.[chatKey];
        if (chatOverride?.agenda?.enabled) {
            const p = sanitizeAgendaWorkingProfile(chatOverride.agenda);
            return {
                source: 'chat',
                key: chatKey,
                mode: ORCH_EXECUTION_MODE_AGENDA,
                planner: p.planner,
                agents: p.agents,
                finalAgentId: p.finalAgentId,
                limits: p.limits,
                lorebookFilter: p.lorebookFilter,
            };
        }
        const p = sanitizeAgendaWorkingProfile(active || {});
        return {
            source: sourceLabel,
            key: keyLabel,
            mode: ORCH_EXECUTION_MODE_AGENDA,
            planner: p.planner,
            agents: p.agents,
            finalAgentId: p.finalAgentId,
            limits: p.limits,
            lorebookFilter: p.lorebookFilter,
        };
    }
    if (executionMode === ORCH_EXECUTION_MODE_DIRECTOR) {
        const sanitized = sanitizeDirectorProfile(active || createDefaultDirectorProfile());
        return {
            source: sourceLabel,
            key: keyLabel,
            ...sanitized,
        };
    }
    // spec
    const presets = (active?.presets && typeof active.presets === 'object') ? active.presets : {};
    const sanitized = sanitizeSpec(active?.spec);
    return {
        source: sourceLabel,
        key: keyLabel,
        mode: ORCH_EXECUTION_MODE_SPEC,
        spec: sanitized,
        presets,
        // Flatten to top-level so `onWorldInfoFinalized` preFilter read and
        // runMeta.lorebookFilter (which drives Channel B lorebook tool
        // filtering) can consume the filter uniformly across all four modes
        // without knowing spec's `.spec.lorebookFilter` nesting.
        lorebookFilter: sanitized.lorebookFilter,
    };
}

async function runOrchestration(context, payload, messages, profile) {
    // Capture the active orch-preset name once per orchestration run so
    // the mode runtime can hand it to buildSkillRuntimeContext for
    // orch-preset scope filtering. The per-agent / per-node preset
    // variables inside the mode runtimes reference INNER configs (per-agent
    // configs in agenda, per-node presets in spec, sanitized loop profile
    // in loop) that don't carry the top-level orchestrator preset's name.
    //
    // Routes through computeActiveOrchPresetScope (single source of truth
    // with the manage-skills panel) rather than calling getActivePreset
    // directly, which would diverge via sanitizePresetEntry's empty-name
    // → 'Default' folding and ensureDefaultSeeded's side effect.
    // computeActiveOrchPresetScope returns null for chat-override agenda
    // and single-agent mode (no preset library entry backs those profiles).
    // The mode-equality guard is defensive: computeActiveOrchPresetScope
    // reads settings.executionMode which SHOULD already match profile.mode.
    let activeOrchPresetName = '';
    try {
        const settings = extension_settings[MODULE_NAME];
        const activeOrchScope = computeActiveOrchPresetScope(context, settings);
        if (activeOrchScope && activeOrchScope.mode === profile.mode) {
            activeOrchPresetName = String(activeOrchScope.name || '').trim();
        }
    } catch (_) {
        // "no name → no orch-preset filtering" is a valid runtime state; leave activeOrchPresetName = ''
    }

    await context?.eventSource?.emit?.('luker.orchestrator.prepare-tools');
    if (String(profile?.mode || '') === ORCH_EXECUTION_MODE_LOOP) {
        // Loop mode: single-agent tool-call loop. The dispatcher sanitizes
        // here (rather than in the upstream `getEffectiveProfile` pipeline)
        // because spec/agenda/single profiles all share `sanitizeProfile`,
        // while V3 loop has its own canonical sanitizer that lives next to
        // its data. Loop runtime returns its own envelope shape; main.js
        // adapts it back to the spec-shaped `{ stageOutputs, ... }` so the
        // post-run capsule path (`buildCapsule` → `injectCapsuleToPayload`
        // → `storeCompletedOrchestrationSnapshot`) is reused unchanged.
        const loopProfile = {
            ...sanitizeLoopProfile(profile),
            source: profile.source,
            key: profile.key,
        };
        const { runLoopOrchestration } = await import('./loop-runtime.js');
        const loopRun = await runLoopOrchestration(context, payload, loopProfile, {
            settings: extension_settings[MODULE_NAME],
            activeOrchPresetName,
        });
        const capsuleText = String(loopRun?.capsule || '').trim();
        const stageOutputs = capsuleText
            ? [{
                id: 'loop',
                mode: 'serial',
                nodes: [{ node: 'finalize', output: capsuleText }],
            }]
            : [];
        return {
            stageOutputs,
            previousNodeOutputs: new Map(),
            runtimeTrace: loopRun?.runtimeTrace || null,
            reviewRerunCount: 0,
        };
    }
    if (String(profile?.mode || '') === ORCH_EXECUTION_MODE_AGENDA || String(profile?.source || '') === 'agenda') {
        const { runAgendaOrchestration } = await import('./agenda-runtime.js');
        return runAgendaOrchestration(context, payload, messages, profile, { activeOrchPresetName });
    }
    const { runSpecOrchestration } = await import('./spec-runtime.js');
    return runSpecOrchestration(context, payload, messages, profile, { activeOrchPresetName });
}

function getFinalStageSnapshot(stageOutputs) {
    const compact = compactStageOutputs(stageOutputs);
    if (!Array.isArray(compact) || compact.length === 0) {
        return null;
    }
    const last = compact[compact.length - 1];
    if (!last || !Array.isArray(last.nodes)) {
        return null;
    }
    return {
        id: String(last.id || `stage_${compact.length}`),
        mode: String(last.mode || 'serial').toLowerCase() === 'parallel' ? 'parallel' : 'serial',
        nodes: last.nodes
            .map(node => ({
                node: String(node?.node || ''),
                output: normalizeNodeOutputForSnapshot(node?.output),
            }))
            .filter(node => node.node),
    };
}

function extractNodeInjectionText(nodeOutput) {
    if (typeof nodeOutput === 'string') {
        const text = String(nodeOutput);
        return text.trim() ? text : '';
    }
    return '';
}

function buildCapsule(stageOutputs, customInstructionOverride) {
    const finalStage = getFinalStageSnapshot(stageOutputs);
    const settings = extension_settings[MODULE_NAME];
    const overrideTrimmed = typeof customInstructionOverride === 'string'
        ? customInstructionOverride.trim()
        : '';
    const customInstruction = overrideTrimmed
        || String(settings?.capsuleCustomInstruction || '').trim();
    const finalTexts = Array.isArray(finalStage?.nodes)
        ? finalStage.nodes
            .map(node => extractNodeInjectionText(node?.output))
            .filter(Boolean)
        : [];
    const body = finalTexts.length <= 1
        ? (finalTexts[0] || '')
        : finalTexts.join('\n\n');
    if (!body) {
        return '';
    }
    if (!customInstruction) {
        return body;
    }
    return `${customInstruction}\n\n${body}`;
}

function reapplyLatestCapsuleInjection(context) {
    const chatKey = getChatKey(context);
    const activeSnapshot = getActiveSnapshot();
    if (!activeSnapshot || typeof activeSnapshot !== 'object') {
        return;
    }
    if (String(activeSnapshot.chatKey || '') !== String(chatKey || '')) {
        return;
    }
    const rebuiltText = buildCapsule(Array.isArray(activeSnapshot.stageOutputs) ? activeSnapshot.stageOutputs : []);
    const nextText = String(rebuiltText || activeSnapshot.capsuleText || '').trim();
    const updatedSnapshot = {
        ...activeSnapshot,
        capsuleText: nextText,
    };
    setActiveSnapshot(updatedSnapshot);
    clearCapsulePrompt(context);
    persistEditedSnapshotToFloorState(context, updatedSnapshot).then(result => {
        if (!result.ok) {
            console.warn(`[${MODULE_NAME}] reapplyLatestCapsuleInjection persist failed (reason=${result.reason}, hint=${result.hint})`);
        }
    });
}

async function onWorldInfoFinalized(payload) {
    const context = getContext();
    const settings = extension_settings[MODULE_NAME];

    if (!settings.enabled) {
        return;
    }
    if (!shouldRunOrchestrationForPayload(payload)) {
        return;
    }
    // Apply per-preset world book filter before any downstream reads.
    // This mutates payload's WI arrays in place; ST core re-reads them
    // downstream (via {...worldInfoResolution, ...payload}), then joins
    // and passes to prepareOpenAIMessages — covers all four modes
    // (spec/agenda/loop/director) with one hook.
    //
    // Applies only to the current turn's WI join; upstream stage/agent
    // outputs from earlier in the same run are unaffected — filter changes
    // take effect from the next turn.
    let preFilterProfile = null;
    try {
        preFilterProfile = getEffectiveProfile(context);
        const preFilter = preFilterProfile?.lorebookFilter;
        if (preFilter) {
            applyProfileWorldInfoFilter(payload, preFilter);
        }
    } catch (err) {
        console.warn('[orchestrator] applyProfileWorldInfoFilter failed', err);
    }
    if (orchInFlight) {
        return;
    }
    if (isAbortSignalLike(payload?.signal) && payload.signal.aborted) {
        await loadOrchestratorChatState(context);
        clearCapsulePrompt(context);
        refreshActiveSnapshotFromCache(context);
        await emitOrchestratorResultEvent(context, payload, 'cancelled', {
            reason: 'generation_aborted_before_orchestration',
            note: 'Generation was aborted before orchestration started.',
            includeSnapshot: false,
        });
        updateUiStatus(i18n('Generation aborted. Skipped orchestration.'));
        return;
    }
    orchInFlight = true;
    chatChangeGuard.noteRunStarted(context);
    const pluginAbortController = new AbortController();
    activeOrchRunAbortController = pluginAbortController;
    const linkedAbort = linkAbortSignals(payload?.signal, pluginAbortController.signal);
    // Capture the World Info entries activated for this turn so loop mode's
    // `lorebook_search` can dedup them out of its results — those entries
    // are already injected into the main model context, so re-surfacing
    // them in the loop agent would waste a round. Set is keyed by
    // `${world}.${uid}`, the same shape main-flow World Info uses
    // internally (`world-info.js` builds it from `allActivatedEntries`).
    //
    // Fix: payload.allActivatedEntries has never existed on ST core's
    // wiFinalizedPayload (only worldInfoResolution.activatedEntries does).
    // Previous read was always undefined, silently disabling
    // lorebook_search's dedup. Use the correct source now.
    const activatedEntryKeys = buildActivatedEntryKeysFromPayload(payload);
    const runMeta = {
        activatedEntryKeys,
        // Reference to the in-flight wiFinalizedPayload so loop's
        // `lorebook_force_activate` (and any future force-injection tool)
        // can mutate the same payload `script.js` is about to
        // `joinWorldInfoEntries` on. The push must happen inside the
        // synchronous emit() frame — i.e. inside the loop's tool-call
        // loop, which runs to completion before this `onWorldInfoFinalized`
        // handler returns. Push after emit returns has no effect because
        // join has already materialized worldInfoBefore/After strings.
        wiFinalizedPayload: payload,
        lorebookFilter: preFilterProfile?.lorebookFilter || { bookPattern: '', entryPattern: '' },
    };
    const orchestrationPayload = linkedAbort.signal && linkedAbort.signal !== payload?.signal
        ? {
            ...payload,
            signal: linkedAbort.signal,
            __lukerOrchGenerationSignal: payload?.signal || null,
            __lukerRun: runMeta,
        }
        : {
            ...payload,
            __lukerRun: runMeta,
        };
    let stopRequestedByUser = false;
    let resolveStopRequest = null;
    const stopRequestPromise = new Promise((resolve) => {
        resolveStopRequest = () => {
            if (stopRequestedByUser) {
                return;
            }
            stopRequestedByUser = true;
            if (!pluginAbortController.signal.aborted) {
                pluginAbortController.abort();
            }
            resolve({ stopped: true });
        };
    });

    // Thread `resolveStopRequest` through the payload so the runtime
    // that eventually calls `startRun()` (loop-runtime / spec-runtime /
    // agenda-runtime / director dispatch) can register it as the run's
    // `stopFn`. The run panel's Stop button then takes the fast unwind
    // path (the Promise.race below short-circuits with 'cancelled by
    // user' immediately) instead of waiting for the LLM sender to reject
    // and the runtime catch block to reach `finishRun`.
    orchestrationPayload.__lukerResolveStopRequest = resolveStopRequest;

    try {
        await loadOrchestratorChatState(context);
        throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');
        let profile = getEffectiveProfile(context);
        if (profile.mode === ORCH_EXECUTION_MODE_SINGLE) {
            const message = i18n('Fill in the prompt or reset it to the default.');
            requireStoredPrompt(profile.presets.single_agent.systemPrompt, message);
            requireStoredPrompt(profile.presets.single_agent.userPromptTemplate, message);
        }
        // Director mode produces the assistant message body itself via
        // the GENERATE_TAKEOVER_DISPATCH hook — it does not run on the
        // capsule-injection pipeline. Exit early so we don't try to
        // execute a director profile through the spec/agenda/loop
        // runtimes (which would crash on `profile.presets`).
        if (String(profile?.mode || '') === ORCH_EXECUTION_MODE_DIRECTOR) {
            clearCapsulePrompt(context);
            return;
        }
        profile = await gateCharacterCardCustomToolsBeforeRun(context, profile);
        throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');
        const messages = structuredClone(Array.isArray(payload?.coreChat) ? payload.coreChat : []);
        if (messages.length === 0) {
            clearLatestOrchestrationRuntimeTrace(context);
            clearCapsulePrompt(context);
            refreshActiveSnapshotFromCache(context);
            await emitOrchestratorResultEvent(context, payload, 'cancelled', {
                reason: 'empty_messages',
                note: 'Skipped orchestration because there are no playable messages.',
                includeSnapshot: false,
            });
            return;
        }
        const chatKey = getChatKey(context);
        const anchor = buildLastUserAnchor(context, messages);
        if (canReuseLatestOrchestrationSnapshot(chatKey, anchor)) {
            const capsuleText = String(getActiveSnapshot()?.capsuleText || '').trim();
            if (capsuleText) {
                const reuseTraceStages = String(profile?.mode || '') === ORCH_EXECUTION_MODE_AGENDA
                    ? []
                    : (sanitizeSpec(profile.spec)?.stages || []);
                const reuseTrace = createOrchestrationRuntimeTrace(context, payload, reuseTraceStages, {
                    status: 'reused',
                    note: i18n('Reused previous orchestration snapshot. No nodes executed.'),
                    capsuleText,
                });
                finalizeOrchestrationRuntimeTrace(reuseTrace, 'reused', {
                    capsuleText,
                    note: i18n('Reused previous orchestration snapshot. No nodes executed.'),
                });
                // Director mode produces the assistant message directly via
                // the takeover hook — there is no capsule to inject. Skip
                // here to avoid polluting the prompt with stale text on the
                // reused-snapshot path.
                if (profile?.mode !== ORCH_EXECUTION_MODE_DIRECTOR) {
                    injectCapsuleToPayload(payload, capsuleText, settings);
                }
                throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');
                await emitOrchestratorResultEvent(context, payload, 'reused', {
                    includeSnapshot: true,
                    note: 'Reused previous orchestration snapshot.',
                });
                updateUiStatus(i18n('Orchestrator completed.'));
                return;
            }
        }
        updateUiStatus(i18n('Orchestrator running...'));

        const orchestrationTask = runOrchestration(context, orchestrationPayload, messages, profile);
        void orchestrationTask.catch((error) => {
            if (!stopRequestedByUser) {
                return;
            }
            if (!isAbortError(error, orchestrationPayload?.signal)) {
                console.warn(`[${MODULE_NAME}] Orchestration finished after user stop`, error);
            }
        });
        const raced = await Promise.race([
            orchestrationTask.then(finalRun => ({ stopped: false, finalRun })),
            stopRequestPromise,
        ]);
        if (raced?.stopped) {
            finalizeOrchestrationRuntimeTrace(getLatestOrchestrationRuntimeTrace(context), 'cancelled', {
                note: i18n('Orchestration cancelled by user before completion.'),
            });
            clearCapsulePrompt(context);
            await emitOrchestratorResultEvent(context, payload, 'cancelled', {
                reason: 'user_stopped',
                note: 'Orchestration cancelled by user before completion.',
                includeSnapshot: false,
            });
            updateUiStatus(i18n('Orchestrator cancelled by user.'));
            return;
        }
        const finalRun = raced?.finalRun;
        throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');

        const capsuleText = buildCapsule(finalRun.stageOutputs || [], profile?.capsule_inject?.customInstruction);
        throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');
        // Same director-mode skip: director owns the message body itself,
        // not a capsule injected into the main LLM prompt.
        if (profile?.mode !== ORCH_EXECUTION_MODE_DIRECTOR) {
            injectCapsuleToPayload(payload, capsuleText, settings);
        }
        await storeCompletedOrchestrationSnapshot(context, anchor, capsuleText, finalRun.stageOutputs || []);
        finalizeOrchestrationRuntimeTrace(finalRun?.runtimeTrace || getLatestOrchestrationRuntimeTrace(context), 'completed', {
            capsuleText,
            reviewRerunCount: Number(finalRun?.reviewRerunCount || 0),
        });
        throwIfAborted(orchestrationPayload?.signal, 'Orchestration aborted.');
        await emitOrchestratorResultEvent(context, payload, 'completed', {
            includeSnapshot: true,
            reviewRerunCount: Number(finalRun?.reviewRerunCount || 0),
        });
        updateUiStatus(i18n('Orchestrator completed.'));
    } catch (error) {
        if (isAbortError(error, orchestrationPayload?.signal)) {
            finalizeOrchestrationRuntimeTrace(getLatestOrchestrationRuntimeTrace(context), 'cancelled', {
                note: isAbortSignalLike(payload?.signal) && payload.signal.aborted
                    ? i18n('Generation aborted before orchestration completed.')
                    : i18n('Orchestration cancelled by user.'),
            });
            clearCapsulePrompt(context);
            const generationAborted = Boolean(isAbortSignalLike(payload?.signal) && payload.signal.aborted);
            updateUiStatus(generationAborted
                ? i18n('Generation aborted. Skipped orchestration.')
                : i18n('Orchestrator cancelled by user.'));
            await emitOrchestratorResultEvent(context, payload, 'cancelled', {
                reason: generationAborted ? 'generation_aborted' : 'orchestration_cancelled',
                note: generationAborted
                    ? 'Generation aborted before orchestration completed.'
                    : 'Orchestration cancelled by user.',
                includeSnapshot: false,
            });
            return;
        }
        finalizeOrchestrationRuntimeTrace(getLatestOrchestrationRuntimeTrace(context), 'failed', {
            error: String(error?.message || error),
        });
        clearCapsulePrompt(context);
        console.warn(`[${MODULE_NAME}] Orchestration failed`, error);
        const failText = i18nFormat('Orchestrator failed: ${0}', String(error?.message || error));
        updateUiStatus(failText);
        await emitOrchestratorResultEvent(context, payload, 'failed', {
            reason: 'runtime_error',
            error: String(error?.message || error),
            includeSnapshot: false,
        });
        notifyError(failText);
    } finally {
        linkedAbort.cleanup();
        if (activeOrchRunAbortController === pluginAbortController) {
            activeOrchRunAbortController = null;
        }
        orchInFlight = false;
        chatChangeGuard.noteRunFinished();
    }
}

async function onMessageDeleted(_chatLength, _details) {
    // Floor-state is settled by core before this listener fires (via
    // settleMessageDeleted). Tail-deletes naturally drop their snapshots
    // from the data namespace; for middle deletes — which shift every
    // higher floor's chat-array index down by one — floor-tagged commits
    // come out of sync, but the consume-time check in
    // `pickLatestValidSnapshot` filters them via anchorHash + is_user.
    // We just refresh the cache and the UI here.
    const context = getContext();
    const { activeChanged, mapChanged } = await refreshOrchestratorStateAfterStructuralEvent(context);
    if (activeChanged || mapChanged) {
        clearCapsulePrompt(context);
    }
}

async function onMessageEdited(_messageId, _mutationMeta = null) {
    // Floor-state has no MESSAGE_EDITED settle path — edits don't change
    // chat structure, only message content. The active snapshot is
    // content-bound by `anchorHash`, so a stale entry is detected at
    // consume time and naturally rejected. The data namespace is left
    // as-is; orphan entries get reaped when the owning floor is itself
    // deleted or overwritten.
    const context = getContext();
    const { activeChanged } = await refreshOrchestratorStateAfterStructuralEvent(context);
    if (activeChanged) {
        clearCapsulePrompt(context);
    }
}

function notifySuccess(message) {
    if (typeof toastr !== 'undefined') {
        toastr.success(String(message));
    }
}

function notifyError(message) {
    if (typeof toastr !== 'undefined') {
        toastr.error(String(message));
    }
}

function buildLatestOrchestrationStateSummary(context) {
    const entry = getLatestOrchestrationEntry(context);
    const anchorCount = getLoadedOrchestrationHistoryAnchors(context).length;
    if (entry?.anchorFloor) {
        return i18nFormat('Last run state: user turn ${0} · stored anchors ${1}', entry.anchorFloor, anchorCount);
    }
    if (anchorCount > 0) {
        return i18nFormat('Last run state: none · stored anchors ${0}', anchorCount);
    }
    return i18n('Last run state: none');
}

// ── Skill chips hydration ────────────────────────────────────────────────

// Brief inventory cache shared across all chip mounts in a single popup
// re-render. Re-rendering the popup triggers a fresh load (since the
// per-refresh closure is new), but the inventory itself is cached for the
// duration of one refresh so 6+ chip blocks reuse one REST call.
let _chipInventoryPromise = null;
let _chipInventoryStamp = 0;
const CHIP_INVENTORY_TTL_MS = 5000;

async function loadChipsInventory(force = false) {
    const now = Date.now();
    if (!force && _chipInventoryPromise && (now - _chipInventoryStamp) < CHIP_INVENTORY_TTL_MS) {
        return _chipInventoryPromise;
    }
    _chipInventoryStamp = now;
    _chipInventoryPromise = (async () => {
        try {
            const list = await skillsApi.list({ scope: 'all' });
            return Array.isArray(list) ? list : [];
        } catch (err) {
            console.warn(`[${MODULE_NAME}] failed to load skill inventory for chips:`, err);
            return [];
        }
    })();
    return _chipInventoryPromise;
}

function updateUiStatus(text) {
    console.debug(`[${MODULE_NAME}]`, String(text || ''));
}

async function openOrchestratorSkillManager() {
    const context = getContext();
    await openSkillManagerPanel({ context, initialScope: computeActiveOrchPresetScope(context, extension_settings[MODULE_NAME]), t: i18n });
    _chipInventoryPromise = null;
    _chipInventoryStamp = 0;
    invalidateSkillInventory();
}

// 本会话内已经提示过「角色卡自带编排」的头像集合，避免重复打扰同一张角色卡
const promptedCardOrchestratorAvatars = new Set();

function syncDrawerEnabledCheckbox() {
    notifyOrchSettingsChanged({ emitConfigChanged: false });
}

/**
 * 切换角色卡时，若当前未开启编排且该角色卡自带专属编排配置，
 * 弹出一条克制的轻提示 Toast（同一角色卡每会话最多提示一次），提供一键临时启用并打开编排工作区。
 */
function maybePromptCardOrchestratorToast(ctx) {
    try {
        if (!ctx || ctx.groupId) return;
        if (extension_settings[MODULE_NAME]?.enabled) return;
        const avatar = getCurrentAvatar(ctx);
        if (!avatar || promptedCardOrchestratorAvatars.has(avatar)) return;
        if (!hasCharacterDedicatedOrchestratorConfig(ctx, avatar)) return;
        if (typeof toastr === 'undefined' || typeof toastr?.info !== 'function') return;

        promptedCardOrchestratorAvatars.add(avatar);
        const promptText = escapeHtml(i18n('This character card includes plot orchestration (increases reply latency and request count). Temporarily enable it?'));
        const btnLabel = escapeHtml(i18n('Enable & View'));
        const html = `<div class="orchestrator-card-toast"><div>${promptText}</div><div style="margin-top:6px;"><button type="button" class="menu_button orchestrator-card-toast-enable">${btnLabel}</button></div></div>`;
        const $toast = toastr.info(html, i18n('Orchestrator'), {
            escapeHtml: false,
            timeOut: 10000,
            extendedTimeOut: 4000,
            closeButton: true,
            tapToDismiss: false,
        });
        if ($toast && typeof $toast.find === 'function') {
            $toast.find('.orchestrator-card-toast-enable').on('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const liveCtx = getContext();
                ensureSettings();
                extension_settings[MODULE_NAME].enabled = true;
                applyCharacterExecutionModeForAvatar(liveCtx, extension_settings[MODULE_NAME], avatar);
                saveSettingsDebounced();
                syncDrawerEnabledCheckbox();
                try { liveCtx?.eventSource?.emit?.(ORCH_CONFIG_CHANGED_EVENT); } catch (_) { /* 忽略派发异常 */ }
                const wb = getWorkbenchApi(liveCtx);
                wb?.notify?.();
                if (typeof wb?.open === 'function') {
                    void wb.open({ ws: 'orch', chrome: 'focused' });
                } else {
                    void Promise.all([
                        import('../../lens-shared/workspace-popup.js'),
                        import('./lens/index.js'),
                    ]).then(([{ openWorkspaceInPopup }, { createOrchWorkspace }]) => {
                        const workspace = createOrchWorkspace({ isEnabled: () => true, advancedOnly: false });
                        return openWorkspaceInPopup(workspace, { title: i18n('Orchestration') });
                    }).catch((err) => {
                        console.error(`[${MODULE_NAME}] Failed to open orchestration workspace popup:`, err);
                    });
                }
                try { toastr.clear($toast); } catch (_) { /* 忽略清理异常 */ }
            });
        }
    } catch (err) {
        console.warn(`[${MODULE_NAME}] card orchestrator toast failed:`, err);
    }
}

function ensureUi() {
    if (typeof document === 'undefined') {
        return;
    }
    // 设置界面由声明驱动：工作台可用时注册进工作台、抽屉只留一行入口；否则在抽屉渲染完整原生设置
    if (document.getElementById(UI_BLOCK_ID)) {
        syncDrawerEnabledCheckbox();
        return;
    }
    import('./settings-def.js')
        .then(({ mountOrchestratorSettings }) => mountOrchestratorSettings(UI_BLOCK_ID))
        .catch(err => console.error(`[${MODULE_NAME}] Failed to mount settings`, err));
}

jQuery(() => {
    const context = getContext();
    ensureStyles();
    ensureUi();
    import('./lens/index.js')
        .then(({ initOrchestraLens }) => initOrchestraLens())
        .catch(err => console.error(`[${MODULE_NAME}] Failed to start Orchestra Lens`, err));
    const settingsChanged = ensureSettings();
    syncDrawerEnabledCheckbox();
    if (settingsChanged) {
        saveSettingsDebounced();
    }
    chatChangeGuard.evaluateChatChange(context);
    context.eventSource.on(ORCH_CONFIG_CHANGED_EVENT, syncDrawerEnabledCheckbox);
    wirePresetLibraryMigrationPersist();
    void rehydrateBridgedSillyTavernTools(extension_settings[MODULE_NAME]);
    // Register skill_list / skill_read / skill_search on the orchestrator's
    // Layer-2 extension registry so `executeLoopTool` can dispatch them.
    // The same tools are also registered on the ToolManager (via
    // `registerSkillAgentTools` at app boot) for non-orchestrator callers;
    // this registration is what makes them reachable inside the orchestrator.
    try {
        registerSkillOrchestrationTools();
    } catch (err) {
        console.warn(`[${MODULE_NAME}] failed to register skill orchestration tools:`, err);
    }
    // Hook orch-preset export: ask whether to bundle the skills active for
    // the preset, keyed by (mode, preset name) derived from the payload's
    // `mode` + `profile.name`. The embed lifecycle and the chat completion
    // preset export hook are registered by core.
    if (context.eventTypes?.ORCH_PRESET_EXPORT_READY) {
        context.eventSource.on(context.eventTypes.ORCH_PRESET_EXPORT_READY, async (payload) => {
            try {
                await maybeAttachSkillsToOrchPresetExport({ context, payload, t: i18n });
            } catch (err) {
                console.error(`[${MODULE_NAME}] orch-preset export skills attachment failed:`, err);
                if (typeof toastr !== 'undefined') {
                    toastr.error(i18n('Failed to bundle skills with preset: ${0}').replace('${0}', err?.message || String(err)));
                }
            }
        });
    }
    // Keep orchestrator global settings, presetLibraries, and card-embedded
    // presetLibraries synchronized when chat connection profiles or OpenAI
    // presets are renamed. Deleted names are preserved so UI displays "(missing)"
    // and runs fail fast without rewriting character cards.
    const syncOrchestratorBindings = async ({ topKeys, libraryField, matcher, nextValue, label }) => {
        try {
            let mutatedSettings = false;
            const settings = extension_settings[MODULE_NAME];
            if (settings && typeof settings === 'object') {
                if (syncNamedBindings(settings, topKeys, matcher, nextValue)) {
                    mutatedSettings = true;
                }
                if (syncLibraryFieldReference(settings.presetLibraries, libraryField, matcher, nextValue)) {
                    mutatedSettings = true;
                }
                if (syncChatOverridesFieldReference(settings.chatOverrides, libraryField, matcher, nextValue)) {
                    mutatedSettings = true;
                }
            }
            if (mutatedSettings) saveSettingsDebounced();

            let mutatedCard = false;
            const liveCtx = getContext() || context;
            const characters = Array.isArray(liveCtx?.characters) ? liveCtx.characters : [];
            for (let i = 0; i < characters.length; i++) {
                const ext = characters[i]?.data?.extensions?.[MODULE_NAME];
                if (!ext || typeof ext !== 'object') continue;
                const libChanged = syncLibraryFieldReference(ext.presetLibraries, libraryField, matcher, nextValue);
                const legacyChanged = syncLegacyOverrideFieldReference(ext.override, libraryField, matcher, nextValue);
                if (libChanged || legacyChanged) {
                    mutatedCard = true;
                    await persistOrchestratorCharacterExtension(liveCtx, i, { ...ext });
                }
            }
            if (mutatedSettings || mutatedCard) {
                notifyOrchSettingsChanged();
            }
        } catch (err) {
            console.error(`[${MODULE_NAME}] ${label} sync failed:`, err);
        }
    };

    subscribeBindingLifecycle(context.eventSource, context.eventTypes, {
        onChatConnectionRenamed: ({ oldName, newName }) => syncOrchestratorBindings({
            topKeys: ['llmNodeApiPresetName'],
            libraryField: 'apiPresetName',
            matcher: oldName,
            nextValue: newName,
            label: 'CONNECTION_PROFILE_UPDATED',
        }),
        onPresetRenamed: ({ oldName, newName }) => syncOrchestratorBindings({
            topKeys: ['llmNodePresetName'],
            libraryField: 'promptPresetName',
            matcher: oldName,
            nextValue: newName,
            label: 'PRESET_RENAMED',
        }),
    });
    clearCapsulePrompt(context);
    syncCharacterEditorWithActiveAvatar(context);
    maybePromptCardOrchestratorToast(context);
    void loadOrchestratorChatState(context);

    if (context.eventTypes.GENERATION_WORLD_INFO_FINALIZED) {
        context.eventSource.on(context.eventTypes.GENERATION_WORLD_INFO_FINALIZED, onWorldInfoFinalized);
    }
    // Pre-composition hook for director-mode read-only preset override.
    // Attaches DIRECTOR_PURE_PRESET_BODY to `params.llmPresetOverride` so core
    // `Generate()` -> `prepareOpenAIMessages()` composes the `<story_context>`
    // array against a local isolated settings snapshot without mutating global
    // `oai_settings`, touching `#settings_preset_openai`, writing settings to
    // disk, or emitting `PRESET_CHANGED` / `OAI_PRESET_CHANGED_*`.
    // Applies only to the four generation types director takes over — quiet /
    // impersonate / dryRun are left untouched.
    if (context.eventTypes.GENERATION_AFTER_COMMANDS) {
        context.eventSource.on(context.eventTypes.GENERATION_AFTER_COMMANDS, (type, params, dryRun) => {
            if (dryRun) return;
            if (!params || typeof params !== 'object') return;
            if (!extension_settings[MODULE_NAME]?.enabled) return;
            if (!DIRECTOR_TAKEOVER_GEN_TYPES.has(String(type || ''))) return;
            const profile = getEffectiveProfile(getContext());
            if (!profile || String(profile.mode || '') !== ORCH_EXECUTION_MODE_DIRECTOR) return;
            params.llmPresetOverride = DIRECTOR_PURE_PRESET_BODY;
        });
    }
    // Director-mode subscriber: when the active profile runs in director
    // mode, claim the takeover handle so the orchestrator produces the
    // assistant message body directly (instead of injecting a capsule
    // and letting the main LLM write the body). Subscription is registered
    // unconditionally — the handler returns synchronously without claiming
    // when the active profile is in any other mode.
    if (context.eventTypes.GENERATE_TAKEOVER_DISPATCH) {
        context.eventSource.on(context.eventTypes.GENERATE_TAKEOVER_DISPATCH, async (eventData) => {
            // Re-resolve the live context on every dispatch. The init-time
            // closure's `context.chatId` is a snapshot frozen at ST startup
            // (getContext returns a plain object with `chatId` materialized
            // from `characters[this_chid].chat`, not a getter), so using it
            // for `getChatKey` makes the trace bind to the wrong chat and
            // the popup later fails to look it up. Same reason
            // `onWorldInfoFinalized` calls `getContext()` per event.
            const context = getContext();
            try {
                if (!extension_settings[MODULE_NAME]?.enabled) return;

                let profile = getEffectiveProfile(context);
                if (!profile) return;
                // Bail early when the active profile is not director —
                // we used to fall through and `acquirePlaceholderMessageId`
                // would push an empty assistant bubble before the
                // downstream `handleDirectorDispatch` early-returns
                // because of the mode mismatch. That left a stray empty
                // assistant message at the bottom of the chat for every
                // spec / agenda / loop turn. The dispatch event must be
                // a no-op for non-director profiles.
                if (String(profile.mode || '') !== ORCH_EXECUTION_MODE_DIRECTOR) {
                    return;
                }
                profile = await gateCharacterCardCustomToolsBeforeRun(context, profile);
                if (eventData?.abortSignal?.aborted) {
                    return;
                }

                // Capture the GENERATE_TAKEOVER_DISPATCH eventData reference
                // (not a messages snapshot) so the cache resolves
                // `eventData.generateData.prompt` lazily on each get().
                // CHAT_COMPLETION_SETTINGS_READY is emitted from the takeover
                // branch in script.js *after* this listener runs (the order
                // is forced by the takeover protocol — core can only know a
                // takeover happened by emitting dispatch first). A
                // chat-completion hook firing in that later emit may replace
                // `generate_data.prompt` with a new array (a prompt-injection
                // loader may splice its entries in); lazy resolution
                // ensures director agents reading the cache later in the
                // turn see that replacement.
                // ST's Generate() stores the chat-completion messages array
                // on `generate_data.prompt` — legacy name carried over from
                // the text-completion path (`prepareOpenAIMessages` returns
                // `[chat, counts]` and script.js:8162 does
                // `generate_data = { prompt: prompt }`).
                if (Array.isArray(eventData?.generateData?.prompt)) {
                    directorContentCache.set({ eventData });
                } else {
                    console.warn(`[${MODULE_NAME}] GENERATE_TAKEOVER_DISPATCH missing generateData.prompt — director will run with empty story context`);
                    directorContentCache.clear();
                }

                const settings = extension_settings[MODULE_NAME];

                // Main agent and sub-agents both decide chunk-level
                // streaming from the per-call preset's `stream_openai`
                // flag (probed via context.isStreamingPresetEnabled).
                // When true, the dispatcher consumes the generateTaskStream
                // channel and forwards deltas via opts.onChunk so director-
                // runtime can push the live text into the reasoning fold
                // as it arrives; when false, plain generateTask returns
                // the terminal payload in one shot. The two paths return
                // identical assistantText + toolCalls.
                const generateTaskRouter = async ({ onChunk, ...opts } = {}) => {
                    const streamChunks = typeof context?.isStreamingPresetEnabled === 'function'
                        && context.isStreamingPresetEnabled(opts?.llmPresetName || '');
                    if (streamChunks) {
                        const { stream, result } = context.generateTaskStream(opts);
                        if (typeof onChunk === 'function') {
                            (async () => {
                                try {
                                    for await (const chunk of stream) {
                                        try { onChunk(chunk); } catch (_) { /* best-effort */ }
                                    }
                                } catch (_) { /* errors surface through `result` */ }
                            })();
                        }
                        return await result;
                    }
                    return await context.generateTask(opts);
                };

                // Resolve target message id for director-runtime's handle
                // seed. The kernel (script.js takeover branch) owns chat-
                // array mutation in production via its own setOnUpdate
                // listener — placeholder push, DOM bubble render,
                // message_updated emits, post-generation pipeline,
                // saveReply routing all live in the kernel now. This
                // acquirer just points at the slot the takeover will
                // write into so the handle's originalText / originalReasoning
                // come from the right source:
                //   - chat tail is assistant → reuse it (regenerate /
                //     continue / swipe — kernel preserves that slot)
                //   - chat tail is user or chat empty → kernel will
                //     allocate a fresh bottom slot at `chat.length`;
                //     handing director-runtime that future index makes
                //     originalText / originalReasoning default to '' via
                //     undefined chat lookup, which is correct for `normal`.
                const acquirePlaceholderMessageId = async () => {
                    const lastIdx = context.chat.length - 1;
                    const last = lastIdx >= 0 ? context.chat[lastIdx] : null;
                    if (last && last.is_user === false) {
                        return lastIdx;
                    }
                    return context.chat.length;
                };

                // Open the run-panel store for this director turn. abortFn
                // calls ST's stopGeneration() — same effect as the user
                // pressing the global stop button. abortController.signal
                // (which director-runtime consumes via eventData.abortSignal)
                // goes aborted and the run unwinds.
                //
                // `stopFn` is the fast-unwind path the run-panel Stop button
                // prefers over raw `abortFn`. Director does NOT run through
                // the `Promise.race([orchestrationTask, stopRequestPromise])`
                // in onWorldInfoFinalized (that wrapper early-returns for
                // director mode at main.js:1116) and its
                // `handleDirectorDispatch` returns synchronously while a
                // background IIFE keeps running the tool-call loop — so
                // `finishRun` is buried inside that IIFE's `finally { await
                // handle.complete; ... }` and only fires whenever the loop
                // actually reaches a terminal state (which can be
                // arbitrarily late when the LLM sender is stuck or the
                // current round is waiting on a local tool). Without a
                // `stopFn` the panel's Stop button falls back to raw
                // `abortFn` and the RUN_FINISHED event that clears the
                // header bar / freezes the timer / hides the stop button
                // never fires until the background IIFE settles, leaving
                // the panel visibly "stopping" long after the user's
                // message-send button already flipped back to send.
                //
                // Fix: fire the underlying abort AND immediately fold the
                // panel run to `aborted` so `_renderRunFinished` runs and
                // the header/timer/button converge with the user's intent
                // right away. director-runtime's finally block later calls
                // `finishRun` again with the resolved handle status; the
                // second call throws in `ensureRunningMatchesId` when the
                // run has since been replaced/cleared and the caller's
                // existing try/catch swallows it (see
                // director-runtime.js:311 "store may already be cleared").
                // When the run is still in place, the second `finishRun`
                // just overwrites status/endedAt with the real terminal
                // state and re-emits RUN_FINISHED — the panel handler is
                // idempotent (rerunning _renderRunFinished with the same
                // run only refreshes the elapsed number and re-hides the
                // already-hidden stop button).
                let directorRunId;
                chatChangeGuard.noteRunStarted(context);
                directorRunId = startRun({
                    mode: 'director',
                    chatKey: getChatKey(context),
                    abortFn: () => { try { getContext().stopGeneration(); } catch (_) { /* best-effort */ } },
                    stopFn: () => {
                        try { getContext().stopGeneration(); } catch (_) { /* best-effort */ }
                        try {
                            finishRun({
                                runId: directorRunId,
                                status: 'aborted',
                                error: 'user_stopped',
                            });
                        } catch (_) { /* run may already have settled */ }
                    },
                });

                await context?.eventSource?.emit?.('luker.orchestrator.prepare-tools');
                const [
                    { handleDirectorDispatch },
                    { executeLoopTool },
                    { attachNotesFloorState },
                ] = await Promise.all([
                    import('./director-runtime.js'),
                    import('./loop-tools.js'),
                    import('./loop-runtime.js'),
                ]);

                await handleDirectorDispatch(eventData, {
                    profile,
                    chat: context.chat,
                    acquirePlaceholderMessageId,
                    getContentPayload: () => directorContentCache.get(),
                    generateTask: generateTaskRouter,
                    generateTaskStreamForMainAgent: generateTaskRouter,
                    // Sub-agent dispatcher receives the raw streaming
                    // provider plus a `(presetName) => boolean` probe and
                    // picks per dispatch whether to pipe chunks into the
                    // reasoning-fold section (preset `stream_openai: true`)
                    // or hand the section the terminal text in one shot
                    // (preset `stream_openai: false`).
                    generateTaskStream: typeof context?.generateTaskStream === 'function'
                        ? (opts) => context.generateTaskStream(opts)
                        : null,
                    isStreamingPresetEnabled: typeof context?.isStreamingPresetEnabled === 'function'
                        ? (presetName) => Boolean(context.isStreamingPresetEnabled(presetName))
                        : null,
                    executeLoopTool: (name, args, deps) => executeLoopTool(name, args, deps),
                    runId: directorRunId,
                    settings,
                    // Notes adapter context — same shape loop-runtime
                    // mounts. Lets sub-agents see persisted notes via the
                    // "## Open Notes" block prepended to their system
                    // prompts. Re-read on every sub dispatch so notes
                    // written by an earlier sub-agent in this session
                    // show up for later ones.
                    contextForNotes: await (async () => {
                        // Base the overlay on the extension context via
                        // prototype chain so `attachNotesFloorState` ->
                        // `getNotesFloorStateInstance` can reach the live
                        // `createFloorState` factory. A bare `{}` here
                        // makes the adapter open as null (the loader
                        // throws "createFloorState API is unavailable"
                        // and falls through to the catch). The director
                        // dispatcher rebuilds the per-tool-call ctx via
                        // `Object.create(contextForNotes)` so prototype-
                        // side ST APIs (e.g. `updateChatState`) remain
                        // reachable — Layer-2 tools that lazily open
                        // chat-scoped state (memory-graph's session)
                        // depend on this. Mirrors loop-runtime's
                        // `attachToolContext`.
                        const notesCtx = Object.create(context);
                        await attachNotesFloorState(notesCtx);
                        return notesCtx;
                    })(),
                    // memory-graph's session is opened lazily inside its
                    // Layer-2 tools (per-ctx WeakMap cache) — orchestrator
                    // no longer threads one. Sub-agent dispatcher's
                    // executeLoopTool sees the ctx and the memory_* exec
                    // wrappers open / cache the session on first call.
                    // Visible failure surface. Director takes over the
                    // GENERATE path, so ST core's sender never gets to
                    // toast on its behalf — we have to do it here when
                    // the loop blows up (e.g. backend 500 mid-stream).
                    notifyError: (msg) => {
                        try {
                            if (typeof toastr === 'object' && typeof toastr?.error === 'function') {
                                toastr.error(String(msg || 'Unknown error'), 'Orchestrator (director)');
                            }
                        } catch (_) { /* toast is best-effort */ }
                    },
                });
                const handleComplete = eventData?.takeoverHandle?.complete;
                if (handleComplete && typeof handleComplete.finally === 'function') {
                    void handleComplete.finally(() => {
                        chatChangeGuard.noteRunFinished();
                    });
                } else {
                    chatChangeGuard.noteRunFinished();
                }
            } catch (err) {
                chatChangeGuard.noteRunFinished();
                console.warn(`[${MODULE_NAME}] GENERATE_TAKEOVER_DISPATCH handler failed:`, err);
            }
        });
    }
    if (context.eventTypes.MESSAGE_DELETED) {
        context.eventSource.on(context.eventTypes.MESSAGE_DELETED, onMessageDeleted);
    }
    if (context.eventTypes.MESSAGE_EDITED) {
        context.eventSource.on(context.eventTypes.MESSAGE_EDITED, onMessageEdited);
    }
    context.eventSource.on(context.eventTypes.CHAT_CHANGED, (emittedChatId) => {
        const liveContext = getContext();
        const decision = chatChangeGuard.evaluateChatChange(liveContext, emittedChatId);
        if (decision.isSameChat) {
            // Same-chat reload / display re-render broadcast: keep any active
            // run, snapshot cache, and capsule intact.
            syncCharacterEditorWithActiveAvatar(liveContext);
            const run = getCurrentRun();
            if (!orchInFlight && (!run || run.status !== 'running')) {
                void loadOrchestratorChatState(liveContext);
            }
            return;
        }
        abortActiveOrchestratorRun();
        syncCharacterEditorWithActiveAvatar(liveContext);
        maybePromptCardOrchestratorToast(liveContext);
        clearCacheForChatChange();
        const run = getCurrentRun();
        if (run && run.status === 'running' && typeof run.abortFn === 'function') {
            try { run.abortFn(); } catch (_) { /* best effort */ }
            try {
                finishRun({ runId: run.runId, status: 'aborted', error: 'chat changed' });
            } catch (_) { /* state may already be clean */ }
        }
        clearCurrentRun();
        clearCapsulePrompt(liveContext);
        void loadOrchestratorChatState(liveContext);
    });

    // Imported character cards land on disk verbatim via
    // /api/characters/import — `customTools[]` embedded in the card's
    // orchestrator profile would otherwise register and run at the next
    // dispatch without ever being shown to the user. Same risk surface
    // as the iter-studio "apply to character" path; same review popup
    // (`reviewIncomingCustomTools`). On "without" / "cancel" we strip
    // the tools (or the whole orchestrator blob for cancel) and persist
    // back to the card so the card on disk reflects the user's call.
    if (context.eventTypes?.CHARACTER_IMPORTED) {
        context.eventSource.on(context.eventTypes.CHARACTER_IMPORTED, async (payload) => {
            try {
                await reviewImportedCardCustomTools(payload?.avatar);
            } catch (err) {
                console.warn(`[${MODULE_NAME}] CHARACTER_IMPORTED review failed:`, err);
            }
        });
    }
    if (context.eventTypes?.CHARACTER_REPLACED) {
        context.eventSource.on(context.eventTypes.CHARACTER_REPLACED, async (payload) => {
            try {
                const avatar = payload?.detail?.character?.avatar;
                const previousExt = payload?.detail?.previousCharacter?.data?.extensions?.[MODULE_NAME] ?? null;
                await reviewImportedCardCustomTools(avatar, { previousExt });
            } catch (err) {
                console.warn(`[${MODULE_NAME}] CHARACTER_REPLACED review failed:`, err);
            }
        });
    }
    if (context.eventTypes?.CHARACTER_RENAMED) {
        context.eventSource.on(context.eventTypes.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
            ensureSettings();
            if (renameCardCustomToolsAllowance(extension_settings[MODULE_NAME], oldAvatar, newAvatar)) {
                saveSettingsDebounced();
            }
        });
    }
    if (context.eventTypes?.CHARACTER_DELETED) {
        context.eventSource.on(context.eventTypes.CHARACTER_DELETED, (payload) => {
            const deletedAvatar = typeof payload === 'string'
                ? payload
                : (payload?.character?.avatar || payload?.avatar || '');
            if (!deletedAvatar) return;
            ensureSettings();
            if (revokeCardCustomToolsAllowance(extension_settings[MODULE_NAME], deletedAvatar)) {
                saveSettingsDebounced();
            }
        });
    }
    if (context.eventTypes?.VFS_MUTATED) {
        const extractFloorStateNamespace = (target) => {
            if (target && typeof target === 'object') {
                return String(target.namespace || '').trim();
            }
            if (typeof target === 'string') {
                const trimmed = target.trim();
                const hashIdx = trimmed.lastIndexOf('#');
                return hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : trimmed;
            }
            return '';
        };
        const isOrchestratorExtSettingsTarget = (target) => {
            if (typeof target === 'string') return target.trim() === MODULE_NAME;
            if (target && typeof target === 'object') {
                return String(target.key || target.extension || target.name || '').trim() === MODULE_NAME;
            }
            return false;
        };
        const touchesOrchestratorSettingsDelta = (mutation) => {
            const ops = mutation?.settingsDelta?.operations;
            if (!Array.isArray(ops)) return false;
            const prefix = `/extension_settings/${MODULE_NAME}`;
            return ops.some((op) => {
                const p = String(op?.path || '');
                return p === prefix || p.startsWith(`${prefix}/`) || p === '/extension_settings';
            });
        };
        context.eventSource.on(context.eventTypes.VFS_MUTATED, async (payload) => {
            const mutations = Array.isArray(payload?.mutations) ? payload.mutations : [];
            if (mutations.length === 0) return;

            let orchExtSettingsChanged = false;
            let anchorsChanged = false;
            let loopNotesChanged = false;
            let characterChanged = false;
            let skillsChanged = false;

            for (const mutation of mutations) {
                const domain = String(mutation?.domain || '').trim().toLowerCase();
                if (
                    (domain === 'ext_settings' && isOrchestratorExtSettingsTarget(mutation.target))
                    || (domain === 'settings' && touchesOrchestratorSettingsDelta(mutation))
                ) {
                    orchExtSettingsChanged = true;
                } else if (domain === 'floor_state') {
                    const ns = extractFloorStateNamespace(mutation.target);
                    if (ns === 'luker_orchestrator_anchors') anchorsChanged = true;
                    else if (ns === 'luker_orch_loop_notes') loopNotesChanged = true;
                } else if (domain === 'character') {
                    characterChanged = true;
                } else if (domain === 'skill' || domain === 'skills') {
                    skillsChanged = true;
                }
            }

            if (!orchExtSettingsChanged && !anchorsChanged && !loopNotesChanged && !characterChanged && !skillsChanged) {
                return;
            }

            try {
                const liveContext = getContext();
                if (orchExtSettingsChanged) {
                    ensureSettings();
                    if (characterChanged) {
                        syncCharacterEditorWithActiveAvatar(liveContext);
                    }
                    for (const mode of ORCH_PRESET_MODES) {
                        reloadPresetDraft(liveContext, mode);
                    }
                    invalidateSkillInventory();
                    _chipInventoryPromise = null;
                    _chipInventoryStamp = 0;
                    void rehydrateBridgedSillyTavernTools(extension_settings[MODULE_NAME]);
                    notifyOrchSettingsChanged();
                    ensureUi();
                } else if (characterChanged) {
                    refreshUiStateFromHost(liveContext);
                    invalidateSkillInventory();
                    _chipInventoryPromise = null;
                    _chipInventoryStamp = 0;
                    notifyOrchSettingsChanged();
                    ensureUi();
                } else if (skillsChanged) {
                    invalidateSkillInventory();
                    _chipInventoryPromise = null;
                    _chipInventoryStamp = 0;
                    notifyOrchSettingsChanged();
                }

                if (anchorsChanged) {
                    const { activeChanged, mapChanged } = await refreshOrchestratorStateAfterStructuralEvent(liveContext);
                    if (activeChanged || mapChanged) {
                        clearCapsulePrompt(liveContext);
                        notifyOrchSettingsChanged();
                    }
                }

                if (loopNotesChanged) {
                    const { emitNotesChanged } = await import('./loop-runtime.js');
                    emitNotesChanged();
                }
            } catch (err) {
                console.error(`[${MODULE_NAME}] VFS_MUTATED refresh failed:`, err);
            }
        });
    }
});
