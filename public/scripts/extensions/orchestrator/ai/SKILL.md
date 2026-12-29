---
name: orchestrator
description: Orchestrator configuration, 4-mode preset libraries (spec/agenda/loop/director), global vs character-card single-scope resolution, floor-state stores, orch-preset skills, capsule injection rules, verified template variables, and live getExtensionApi('orchestrator') usage.
---

# Orchestrator

Use this skill when inspecting, debugging, or authoring Orchestrator configurations, presets, floor-state anchors/notes, or live extension API calls.

## VFS Paths & Persistence

| Path | Mode | Purpose |
|---|---|---|
| `/settings/extensions/orchestrator.json` | RW | Global settings (`enabled`, `executionMode`, `presetLibraries`, `activePresetIds`, `chatOverrides`, API/preset bindings, limits, capsule injection settings) |
| `/character/by-avatar/<avatar>/card.json` | RW | Per-character override under `data.extensions.orchestrator` (`presetLibraries`, `activePresetIds`, `override.mode`) |
| `/chat/floor-state/luker_orchestrator_anchors.json` | RW | Replayed anchor snapshot map `{ [chatIndex]: { anchorHash, capsuleText, stageOutputs } }` for the active chat |
| `/chat/floor-state-logs/luker_orchestrator_anchors.json` | RW | Raw commit log for orchestration anchors (surgical repair only) |
| `/chat/floor-state/luker_orch_loop_notes.json` | RW | Replayed Loop-mode open/closed notes (`entries[]`) for the active chat |
| `/chat/floor-state-logs/luker_orch_loop_notes.json` | RW | Raw commit log for Loop-mode notes (surgical repair only) |
| `/skills/orch-preset/<mode>/<presetName>/<skillName>/...` | RW | Skills scoped to a specific preset in `<mode>` (`spec` \| `agenda` \| `loop` \| `director`) |

Always mutate persistent settings, character overrides, floor-state, and skills through LukerVfs so validation, live UI rehydration, and Undo stay intact.

## Execution Modes & Preset Libraries

Preset-library modes (`ORCH_PRESET_MODES`):

- **`loop`** (default): iterative single-agent loop with tool calls and auto-appended `## Open Notes` backed by `luker_orch_loop_notes`.
- **`director`**: main agent plus optional sub-agent dispatch with `<story_context>` assembly (uses a synthetic pure preset when `includeCharacterCard: false`).
- **`agenda`**: planner (`luker_orch_planner_step`) maintains a todo list, dispatches worker agents serially or in parallel, and finishes via `finalAgentId` (`luker_orch_submit_result`).
- **`spec`**: multi-stage pipeline (`stages[]`: `{ id, mode: 'serial' | 'parallel', nodes[] }`) with worker nodes and review/critic nodes (`type: 'review'`, tools `luker_orch_review_approve` and `luker_orch_request_rerun`, mandatory `review_feedback`).

Additional lightweight mode without a preset library:

- **`single`**: single-call planner driven by `singleAgentSystemPrompt` and `singleAgentUserPromptTemplate`.

Key global settings in `/settings/extensions/orchestrator.json`: `enabled`, `executionMode`, `llmNodeApiPresetName`, `llmNodePresetName`, `includeWorldInfoWithPreset`, `nodeIterationMaxRounds`, `reviewRerunMaxRounds`, `toolCallRetryMax`, `maxRecentMessages`, `rpmLimit`, `capsuleInjectPosition`, `capsuleInjectDepth`, `capsuleInjectRole`, `capsuleCustomInstruction`.

## Global vs Character-Card Override (Single-Scope Rule)

Both global settings (`extension_settings.orchestrator`) and character cards (`character.data.extensions.orchestrator`) store per-mode libraries in `presetLibraries.<mode>` and active pointers in `activePresetIds.<mode>`.

- **Single-scope resolution**: for a given `(avatar, mode)`, if `character.data.extensions.orchestrator.activePresetIds[mode]` is non-empty and points to an existing entry in `character.data.extensions.orchestrator.presetLibraries[mode]`, the character card preset runs (`scope === 'character'`).
- When that active slot is empty (`""`) or missing, runtime uses the global `activePresetIds[mode]` (`scope === 'global'`) without falling back to the first entry in the card library.
- `character.data.extensions.orchestrator.override.mode` pins the preferred execution mode when that character becomes active.
- Do not write legacy `overrideEnabled` flags on new edits; control activation solely via `activePresetIds.<mode>`.

## Floor-State Stores

- **`luker_orchestrator_anchors`**: keyed by 0-based `chatIndex` of the anchored user message (`{ anchorHash, capsuleText, stageOutputs }`). Independent of `is_system` (`/hide`), and validated by `anchorHash` against the live user message before reuse.
- **`luker_orch_loop_notes`**: stores Loop-mode persistent notes (`entries[]` with `id`, `text`, `status`, optional `closure_reason`). Truncates on floor delete/swipe and copies across chat branches automatically via floor-state.

## Capsule Injection & Verified Template Variables

- **Last-stage capsule rule**: ONLY the final stage (or finalizer / loop final result) becomes the capsule injected into the main model prompt at `capsuleInjectPosition` / `capsuleInjectDepth` / `capsuleInjectRole`, prefixed by `capsuleCustomInstruction`. Intermediate node outputs flow downstream as inputs and never inject directly into the main prompt.
- **Verified template variables** (`renderTemplate` for Spec / Single `userPromptTemplate`):
  - `{{recent_chat}}` — recent conversation slice (`maxRecentMessages` assistant turns).
  - `{{last_user}}` — latest user message text.
  - `{{previous_outputs}}` — serialized upstream node outputs.
  - `{{distiller}}` — distiller node output.
- Runtime auto-injects the previous turn's orchestration result out of band. Avoid writing `{{previous_orchestration}}`, obsolete `{{previous_snapshot}}`, or unsupported placeholders such as `{{lorebook}}`.

## Live Browser API (`getExtensionApi('orchestrator')`)

Reserve `wb_app_evaluate` for live inspection, imperative UI actions, or runtime tool bridging when no VFS file applies. Verified methods on `Luker.getContext().getExtensionApi('orchestrator')`:

- **Settings & character scope**: `getSettings()`, `getRuntimePresetScope(context, avatar, mode)`, `getCharacterActivePresetId(context, avatar, mode)`, `getCharacterIndexByAvatar(context, avatar)`, `getCharacterExtensionDataByAvatar(context, avatar)`, `getCharacterSavedExecutionModeByAvatar(context, avatar)`, `applyCharacterExecutionModeForAvatar(context, settings, avatar, opts)`, `setCharacterActivePresetForSavedMode(context, settings, avatar, presetId)`, `persistOrchestratorCharacterExtension(context, characterIndex, modulePayload)`
- **Presets & skills**: `ensureFactoryPreset(settings, mode)`, `collectResolvedSkillsForOrchPreset(payload, options)`, `loadSkillInventory({ force })`, `openSkillManager()`
- **Runtime tools & bridges**: `registerOrchestrationTool(spec)`, `unregisterOrchestrationTool(name)`, `listExtensionTools()`, `bridgeSillyTavernTool(stToolName, opts)`, `unbridgeSillyTavernTool(stToolName)`, `listAvailableSillyTavernTools()`
- **Run state & UI**: `getLastRunSummary()`, `reapplyCapsule()`, `editLastResult()`, `getIterationPromptDefaults()`, `openIterationStudio()`, `openRunDock()`

Example (`wb_app_evaluate` body):

```js
const ctx = Luker.getContext();
const orch = ctx.getExtensionApi('orchestrator');
if (!orch) return { available: false };
const settings = orch.getSettings();
const avatar = ctx.characters?.[ctx.characterId]?.avatar || '';
const mode = settings?.executionMode || 'loop';
return {
    enabled: Boolean(settings?.enabled),
    mode,
    scope: orch.getRuntimePresetScope(ctx, avatar, mode),
    cardActivePresetId: orch.getCharacterActivePresetId(ctx, avatar, mode),
    lastRunSummary: orch.getLastRunSummary(),
    extensionTools: orch.listExtensionTools().map(t => t.name),
};
```
