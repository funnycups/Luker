---
name: luker-vfs-and-schemas
description: Exact LukerVfs mount topology, write-through invariants, and authoritative field schemas for characters, worldbooks, presets, connections, states, variables, regex, skills, and first-party subsystems.
---

# Luker VFS & Data Schemas

Use this skill whenever reading, searching, or mutating persistent Luker data through `wb_bash`, `wb_read`, `wb_edit`, or `wb_write`.

## Mount Topology

| Path | Mode | Backing Resource |
|---|---|---|
| `/env.json` | RO | Active session pointers (`characterAvatar`, `groupId`, `chatId`, `presetRef`), `main_api`, enabled extensions, storage engine, browser tab status |
| `/character/catalog.json` | RO | Compact index of all characters (`avatar`, `name`, `tags`, `creator`, `character_version`) |
| `/character/current` | Symlink | Points to `/character/by-avatar/<avatar>` when a solo character is open |
| `/character/by-avatar/<avatar>/card.json` | RW | Full hydrated V2 character card (`name`, `description`, `data.*`, `data.extensions.*`) |
| `/character/by-avatar/<avatar>/aux_worlds.json` | RW | Character auxiliary worldbooks (`{ "extraBooks": string[] }`, backed by `world_info.charLore` `Array<{ name, extraBooks }>`) |
| `/character/by-avatar/<avatar>/bound-presets/<name>.json` | RW | Character-bound OpenAI preset (`data.extensions.luker.chat_completion_preset.presets[]`) |
| `/character/by-avatar/<avatar>/bound-preset-state/<name>/<ns>.json` | RW | Preset State for character-bound preset `<name>` |
| `/character/by-avatar/<avatar>/state/<ns>.json` | RW | Character State per namespace |
| `/preset/current.json` | Symlink | Active preset: `/preset/<apiId>/<name>.json` (global) or `/character/by-avatar/<avatar>/bound-presets/<name>.json` (character-bound) |
| `/preset/<apiId>/<name>.json` | RW | Global preset (`apiId`: `openai`, `textgenerationwebui`, `kobold`, `novel`, `instruct`, `context`, `sysprompt`, `reasoning`) |
| `/preset/state/<apiId>/<name>/<ns>.json` | RW | Global Preset State per namespace (excludes character-bound `__lc__.*` keys) |
| `/worldbooks/bound.json` & `/worldbooks/bound/` | RO | Active chat worldbook resolution order & symlinks -> `../all/<book>` |
| `/worldbooks/all/<book>/{book.json,meta.json,entries/<uid>.json}` | RW | Full book, top-level metadata/extensions, and per-entry files (`new.json` allocates next integer `uid`) |
| `/chat/{metadata.json,group.json,floors/<idx>.json}` & `/chat/floors.jsonl` | RW / RO | Active chat metadata, active group metadata (`group.json` when a group chat is open), per-floor message JSON, and streamable NDJSON scan view |
| `/chat/state/<ns>.json` & `/chat/floor-state/<ns>.json` | RW | Plain Chat State vs replayed Floor State (backed by `<ns>__floor_log`) |
| `/settings/{power_user,chat_completion,connections,global_variables,world_info_char_lore}.json` | RW | Core settings and character auxiliary worldbook bindings (`connections.json` never exposes raw `secrets.json`) |
| `/settings/comfy-workflows/<name>.json` | RW | ComfyUI image-generation workflow JSON definitions |
| `/settings/quick_replies/<name>.json` | RW | Quick Reply sets |
| `/settings/regex/{allowlist,global,character,preset}.json` & `plugin.json` | RW / RO | Regex execution gates, scoped script arrays (plus `<scope>/<id>.json`), and live plugin providers |
| `/settings/extensions/<ext_key>.json` | RW | Per-extension `extension_settings.<ext_key>` (first-party & third-party; creating a file initializes the key) |
| `/settings/global-state/<ns>.json` | RW | Global State per namespace |
| `/memory-graph/{overview.json,nodes/<id>.json,edges.json}` | RO / RW | Active chat Memory Graph summary, nodes, and edges (commits to `memory_graph__floor_log`) |
| `/skills/<scope>/<name>/...` | RW | Unified skills across all 5 canonical scopes (`workbench`, `global`, `preset/<name>`, `orch-preset/<mode>/<name>`, `character/<avatar>`) |
| `/runtime/{requests,logs,prompt,docs,code}/...` | RO | Request inspector, server/frontend logs, prompt budget & WI trace, official docs, live source tree |
| `/attachments/<name>` | RO | Session-scoped files and images attached by the user in the active Workbench conversation |
| `/scratch/...` (symlink `/tmp`) | RW | Ephemeral per-session workspace & spilled outputs; excluded from Undo ledger |

## Mandatory Write-Through Invariants

- **Never truncate `.json` mounts in place**: shell redirection like `jq . f.json > f.json` opens `f.json` at 0 bytes and triggers `EINVAL`. Write intermediate output to `/scratch/tmp.json` then `cp /scratch/tmp.json f.json`, or use `wb_edit` / `wb_write`.
- **Single-truth paths**: edit primary worldbook on `card.json` (`data.extensions.world`), auxiliary worldbooks on `aux_worlds.json`, and character-bound presets on `bound-presets/<name>.json`.
- **Preset `prompts` & `prompt_order` coherence**: writing a preset automatically syncs `prompt_order` group `character_id: 100001` for added/removed `prompts[]` entries.
- **Worldbook field canonicalization**: writes normalize `enabled` -> `disable: !enabled` and snake_case recursion/logic aliases into canonical camelCase; `entries/new.json` allocates the next free integer `uid`.
- **Floor State single-write contract**: write floor-bound namespaces strictly via `/chat/floor-state/<ns>.json` (appends commit onto `<ns>__floor_log`, requires at least one chat floor). Never write raw `<ns>` under `/chat/state/` when `<ns>__floor_log` exists.
- **Security boundaries**: `secrets.json` is never mounted; `/runtime/logs/server.log` returns `EACCES` for non-admin accounts when multi-user accounts are enabled; `/runtime/` is read-only (`EROFS`).

## Schema Reference Index

Read only the specific reference file needed for your task:

- [references/character-and-worldbook.md](references/character-and-worldbook.md) — Character V2 card fields, `aux_worlds.json`, `bound-presets/`, WorldBook entry schema, `position`/`selectiveLogic`/`role` enums.
- [references/preset-and-connections.md](references/preset-and-connections.md) — OpenAI `prompts[]` & `prompt_order[]` (`100001`), `INJECTION_POSITION`, `chat_completion_sources`, Connection Manager profiles (`chat`/`embed`/`rerank`), Workbench AI slots.
- [references/state-and-variables.md](references/state-and-variables.md) — All 5 State kinds (`global`, `character`, `chat`, `floor`, `preset`), `<ns>__floor_log` semantics, local/global variables, and `extra.var_ops` op-log.
- [references/regex-and-skills.md](references/regex-and-skills.md) — Regex script schema, `placement`/`substituteRegex` enums, `allowlist.json` gates, ReDoS pause & `allowSlow`, User Skill scopes & frontmatter.
- [references/first-party-subsystems.md](references/first-party-subsystems.md) — Memory Graph (`memory_graph`, `memory_lens.tagFilter`, persistent cutoff), Orchestrator (`single`/`loop`/`spec`/`agenda`/`director`), and Image Generation (`sd` / ComfyUI).
