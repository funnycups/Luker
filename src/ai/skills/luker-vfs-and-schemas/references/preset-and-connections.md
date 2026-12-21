# Presets, Prompt Order & Connections Schema Reference

## Preset VFS Paths

- `/preset/current.json` (symlink): resolves to `/preset/<apiId>/<name>.json` when active preset origin is `global`, or `/character/by-avatar/<avatar>/bound-presets/<name>.json` when origin is `character`.
- `/preset/<apiId>/<name>.json` [RW]: global preset files across all 8 canonical `PRESET_FOLDER_BY_API_ID` collections:
  - `openai` (`openAI_Settings`)
  - `textgenerationwebui` (`textGen_Settings`)
  - `kobold` (`koboldAI_Settings`; `koboldhorde` shares this folder)
  - `novel` (`novelAI_Settings`)
  - `instruct`, `context`, `sysprompt`, `reasoning`
- `/preset/state/<apiId>/<name>/<namespace>.json` [RW]: global Preset State (excludes opaque `__lc__.*` character-bound hash keys; those mount under `/character/by-avatar/<avatar>/bound-preset-state/<name>/`).
- `/settings/chat_completion.json` [RW]: active `settings.oai_settings` working parameters.
- `/settings/power_user.json` [RW]: `settings.power_user` (formatting presets, persona descriptions & bindings, UI/rendering options).

## OpenAI / Chat Completion Preset Structure

| Key | Type | Notes |
|---|---|---|
| `openai_max_context` | `number` | Context budget in tokens (built-in utility presets default `1000000`) |
| `openai_max_tokens` | `number` | Max completion output tokens (built-in utility presets default `65535`) |
| `temperature`, `top_p`, `top_k`, `min_p`, `frequency_penalty`, `presence_penalty`, `repetition_penalty` | `number` | Sampling controls |
| `reasoning_effort`, `show_thoughts`, `stream_openai` | scalar | Reasoning & streaming flags |
| `prompts` | `PromptEntry[]` | Ordered dictionary of prompt blocks & built-in markers |
| `prompt_order` | `Array<{ character_id, order }>` | Activation & sequence table; standard default group uses `character_id: 100001` |
| `extensions` | `object` | Preset-bound extensions (e.g. `extensions.regex_scripts`) |

### `prompts[]` Entry Schema

| Field | Type | Meaning |
|---|---|---|
| `identifier` | `string` | Unique ID (built-in marker name or UUID) |
| `name` | `string` | Display label in Prompt Manager |
| `role` | `'system' \| 'user' \| 'assistant'` | Message role |
| `content` | `string` | Prompt body (ignored when `marker: true`) |
| `system_prompt` | `boolean` | Marks built-in/system entry |
| `marker` | `boolean` | True for structural placeholders |
| `injection_position` | `0 \| 1 \| 2` | `0` `RELATIVE` (in `prompt_order`), `1` `ABSOLUTE` (in-chat at depth), `2` `ATTACH_EXISTING` |
| `injection_depth` | `number` | Depth from chat tail when `injection_position === 1` |
| `injection_order` | `number` | Tie-breaker priority when `injection_position === 1` |
| `attach_role`, `attach_index`, `attach_side` | string / number | Target message attachment when `injection_position === 2` (`attach_role`: `system`/`user`/`assistant`; `attach_side`: `start`/`end`) |
| `forbid_overrides` | `boolean` | Prevents character card `system_prompt` / `post_history_instructions` from overriding this block |
| `injection_trigger` | `string[]` | Generation type filter |

Built-in marker identifiers: `main`, `worldInfoBefore`, `personaDescription`, `charDescription`, `charPersonality`, `scenario`, `enhanceDefinitions`, `nsfw`, `worldInfoAfter`, `dialogueExamples`, `chatHistory`, `jailbreak`.

### `prompt_order` Sync Invariant

- `prompt_order` contains `{ character_id: 100001, order: [{ identifier, enabled }] }`.
- Writing a preset via `LukerVfs` automatically adds newly inserted `prompts[]` identifiers to group `100001` (enabled at tail unless explicitly placed) and removes deleted identifiers.

## Connections & Workbench AI Feature Slots (`/settings/connections.json`)

Raw credentials in `secrets.json` are never mounted or exposed.

- `main_api`: active top-level backend (`openai`, `textgenerationwebui`, `kobold`, `novel`, etc.).
- `chat_completion_source` (within `oai_settings`): provider enum including `openai`, `claude`, `makersuite`, `vertexai`, `openrouter`, `custom`, `openai_responses`, `deepseek`, `xai`, `mistralai`, `groq`, `cohere`, `perplexity`, `moonshot`, `fireworks`, `azure_openai`, `siliconflow`, `minimax`, `chutes`, `electronhub`, `nanogpt`, `aimlapi`, `pollinations`, `cometapi`, `zai`, `workers_ai`, `ai21`.
- `extension_settings.connectionManager`:
  - `profiles[]`: unified profile list covering chat completion, embedding (`mode: 'embed'`), and rerank (`mode: 'rerank'`) profiles (each has `id`, `name`, provider/api metadata, model, endpoint/proxy/retry settings; no raw API keys).
  - `selectedProfile`: active main chat connection profile **ID** (`profile.id`).
  - `auxiliaryProfile`: default auxiliary connection profile **name** (`profile.name`; `""` = follow current main chat model), paired with `auxiliaryPreset` (preset name/ref).
- **Connection vs Preset decoupling**: Connection Profiles define *where and which model* to call; Chat Completion Presets define *prompt structure and sampling*.
- **Workbench AI assignment (`extension_settings.workbench.ai`)**:
  - Shape `{ default: { connection, preset }, <slotId>: { connection, preset } }`, where `connection` binds by connection profile **name** (not `id`).
  - Resolution tier order: `target` override -> `shared` Workbench default -> global `auxiliary` profile -> fallback (`builtin` / `current`).
  - Plugins register AI slots via `hooks.aiSlots` (e.g. Workbench Ask, Memory Graph, Orchestrator, Image Generation, CardApp Studio).
