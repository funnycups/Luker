# First-Party Subsystems Schema Reference

## 1. Memory Graph (`memory_graph` & `memory_lens`)

Read the bundled extension skill at `/skills/extensions/memory-graph/memory-graph/SKILL.md` (when Memory Graph is enabled) for `/memory-graph/` VFS paths, `memory_graph.json`, `memory_lens.json` (`tagFilter` active preset rules), `persistentInjectionMaxSeqDistance`, node/edge shapes, and `getExtensionApi('memory-graph')` usage.

---

## 2. Orchestrator (`orchestrator`)

Read the bundled extension skill at `/skills/extensions/orchestrator/orchestrator/SKILL.md` (when Orchestrator is enabled) for 4-mode preset libraries (`spec`/`agenda`/`loop`/`director`), global vs character-card single-scope overrides, `luker_orchestrator_anchors` and `luker_orch_loop_notes` floor-state stores, `/skills/orch-preset/*`, last-stage capsule rules, verified template variables, and `getExtensionApi('orchestrator')` usage.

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
