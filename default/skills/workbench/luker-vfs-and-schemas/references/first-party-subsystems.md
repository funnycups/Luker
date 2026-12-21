# First-Party Subsystems Schema Reference

## 1. Memory Graph (`memory_graph` & `memory_lens`)

### VFS Paths
- `/settings/extensions/memory_graph.json` [RW]: core Memory Graph config & `nodeTypeSchema`.
- `/settings/extensions/memory_lens.json` [RW]: tag filtering (`tagFilter`) shared with extraction/recall.
- `/memory-graph/overview.json` [RO]: node/edge counts by type, latest `seq`, persistent vs recall cutoff, `memory_graph__meta` summary.
- `/memory-graph/nodes/<node_id>.json` [RW]: individual graph node (commits incremental revision to `memory_graph__floor_log` preserving `nodeSeq` / `seqCounter`, triggers store reload + vector sync).
- `/memory-graph/edges.json` [RW]: graph edges array (commits to `memory_graph__floor_log`).
- Backing chat states: `memory_graph__floor_log` (Floor State) and `memory_graph__meta` (non-floor metadata such as `lastRecallTrace`).

### Key Settings (`extension_settings.memory_graph`)
- **Lifecycle**: `enabled`, `autoExtractionEnabled`, `autoCompressionEnabled`, `updateEvery` (default `2`), `extractBatchTurns` (`2`), `extractContextTurns` (`2`), `extractExcludeRecentTurns` (`0`), `extractMode` (`'oneshot' | 'crawl'`), `extractMaxContinuations` (`3`), `extractIncludeWorldInfo` (`true`).
- **Recall & Injection**: `recallEnabled`, `recallMethod` (`'llm'` or RAG/hybrid), `recallInjectPosition` (`world_info_position`, default `4` `atDepth`), `recallInjectDepth` (`9999`), `recallInjectRole` (`0` `SYSTEM`), `recallMaxIterations` (`3`), `recallQueryMessages` (`2`), `recallIncludeWorldInfo` (`true`), `llmVisibleRecentMessages` (`5`, `0` disables hiding).
- **Persistent Injection Horizon**: `persistentInjectionMaxSeqDistance` (`K`, default `0` = no limit).
  - Types with `alwaysInject: true` (and `event_table` hardcoded) inject persistently and are filtered out of recall candidates.
  - When `K > 0`, nodes with `seqTo < latestSeq - K + 1` drop out of persistent injection and fall back into the recall candidate pool.
- **Embeddings & RAG**: `embeddingProfileId`, `rerankProfileId`, `vectorTopK` (`20`), `hybridMaxResults` (`15`), `ragDefaultPerTypeK` (`3`), `ragUseRerank`, `ragUseQueryRewrite`.
- **Node Types (`nodeTypeSchema[]`)**: built-in types are `event` (`event_table`, `alwaysInject: true`, hierarchical compression), `character_sheet` (`character_table`, `latestOnly: true`), `location_state` (`location_table`, `latestOnly: true`), `thread` (`thread_table`, `alwaysInject: true`, `latestOnly: true`).
- **Tag Filter (`extension_settings.memory_lens.tagFilter`)**: `{ enabled: boolean, active: string, presets: Array<{ id, name, black, white }>, mirrorPrompt: boolean }`. `black` (comma-separated tags stripped before extraction, e.g. `think, thinking`) and `white` (tags to keep only) live on the entry in `presets[]` whose `id` matches `active`; top-level `tagFilter.black` / `tagFilter.white` are ignored by runtime. `mirrorPrompt` mirrors main-prompt cleanup regexes into plugin requests.

### Node & Edge Snapshot Shapes
- **Node**: `{ id, type, level ('semantic'), title, parentId, childrenIds[], fields: Record<string, string>, semanticDepth, semanticRollup, seqTo, archived }`.
- **Edge**: `{ from, to, type, seqTo? }`. Symmetric relations (`allied_with`, `hostile_to`, `family_of`, `partner_of`, `related`) canonicalize direction; other canonical relations include `involved_in`, `occurred_at`, `mentions`, `evidence`, `updates`, `advances`, `mentor_of`, `sworn_to`, `debt_owed_to`, `deceiving`.

---

## 2. Orchestrator (`orchestrator`)

### VFS Path
- `/settings/extensions/orchestrator.json` [RW]: global settings, per-mode `presetLibraries`, `activePresetIds`, and `chatOverrides`.

### Execution Modes (`ORCH_EXECUTION_MODES`)
- `loop` (default): iterative single-agent loop with tools and auto-appended `## Open Notes`.
- `director`: main agent + optional sub-agent dispatch with `<story_context>` assembly (uses pure preset when `includeCharacterCard: false`).
- `agenda`: planner (`luker_orch_planner_step`) maintains todo list, dispatches worker agents, finishes via finalizer (`finalAgentId`).
- `spec`: multi-stage pipeline (`stages[]`: `{ id, mode: 'serial' | 'parallel', nodes[] }`) with worker and review/critic nodes (`type: 'review'`, tools `luker_orch_review_approve` / `luker_orch_request_rerun`).
- `single`: lightweight single-call planner without a preset library.

Preset-library modes (`ORCH_PRESET_MODES`): `spec`, `agenda`, `loop`, `director`.

### Core Rules & Settings
- **Last-stage capsule rule**: ONLY the final stage / finalizer output becomes the capsule injected to the main model (at `capsuleInjectPosition`, `capsuleInjectDepth`, `capsuleInjectRole`, prefixed by `capsuleCustomInstruction`). Intermediate node outputs flow downstream only and never inject directly into the main prompt.
- **Verified template variables** (in Spec/Single `userPromptTemplate`): `{{recent_chat}}`, `{{last_user}}`, `{{previous_outputs}}`, `{{distiller}}` (previous orchestration output is auto-injected by runtime).
- **Key settings**: `enabled`, `executionMode`, `llmNodeApiPresetName`, `llmNodePresetName`, `includeWorldInfoWithPreset`, `nodeIterationMaxRounds`, `reviewRerunMaxRounds`, `toolCallRetryMax`, `maxRecentMessages`, `rpmLimit`.

---

## 3. Image Generation (`sd` / ComfyUI)

### VFS Path
- `/settings/extensions/sd.json` [RW]: Image Generation settings (`extension_settings.sd`).

### Key Fields
- `source`: active backend enum (`auto`, `comfy`, `horde`, `sdcpp`, `novel`, `vlad`, `openai`, `google`, `xai`, `openrouter`, `falai`, `bfl`, `stability`, `togetherai`, `aimlapi`, `drawthings`, `pollinations`, `huggingface`, `chutes`, `electronhub`, `nanogpt`, `minimax`, `zai`, `workersai`, `custom`, `chat_image`).
- Generation parameters: `model`, `vae`, `sampler`, `scheduler`, `steps`, `scale`, `width`, `height`, `size_preset`, `default_aspect_ratio`, `resolution_tier`, `seed`, `prompt_prefix`, `negative_prompt`, `prompts` (template map).
- Mode flags: `refine_mode`, `interactive_mode`, `multimodal_captioning`, `snap`, `free_extend`, `function_tool`, `minimal_prompt_processing`.
- **ComfyUI fields**:
  - `comfy_type`: `'standard'` | `'runpod_serverless'` (RunPod Serverless does not support reference image upload / img2img).
  - `comfy_url`, `comfy_runpod_url`, `comfy_workflow` (default `'Default_Comfy_Workflow.json'`), `comfy_prompt`.
  - Reference images / img2img in standard ComfyUI require `%ref_image%` LoadImage nodes in the selected workflow JSON.

---

## 4. Workbench (`workbench`)

### VFS Path
- `/settings/extensions/workbench.json` [RW]: Workbench settings (`extension_settings.workbench`), including AI slot assignments (`ai`), custom Ask system prompt override (`ask.systemPrompt`), visible/denied skills config (`skills`: `{ visible: string[], deny: string[] }`, default `{ visible: ['*'], deny: [] }`), and user-authored Agent custom tools (`customTools[]`).

### Custom Tools Schema (`extension_settings.workbench.customTools[]`)
- `seededDefaultCustomTools` (`boolean`): tracks one-time seeding of built-in example tools (`web_search`) so user deletions are never overwritten on reload.
- `customTools[]`: `Array<{ name: string, displayName: string, description: string, enabled: boolean, parameters: object, body: string }>`.
  - `name` must match `/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/` and cannot shadow built-in `wb_*` tools.
  - `parameters` is an OpenAI JSON Schema object; `body` is an async JavaScript function body compiled at turn start with `(args, ctx)` where `ctx` inherits `Luker.getContext()` plus `{ signal, sessionId, turnId, invokeTool }`.
  - Enabled user custom tools merge alongside extension-registered tools (`getExtensionApi('workbench').registerAgentTool(...)`), with built-in `wb_*` always taking highest precedence and user custom tools overriding extension tools of the same name.
