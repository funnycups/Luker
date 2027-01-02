---
name: luker-vfs-and-schemas
description: Exact LukerVfs mount topology, write-through invariants, and authoritative field schemas for characters, CardApps, groups, multi-chat trees, worldbooks, themes, binary assets, presets, connections, states, variables, regex, skills, admin config, and first-party subsystems.
---

# Luker VFS & Data Schemas

Use this skill whenever reading, searching, or mutating persistent Luker data through `wb_bash`, `wb_read`, `wb_edit`, or `wb_write`.

## Mount Topology

| Path | Mode | Backing Resource |
|---|---|---|
| `/env.json` | RO | Active session pointers (`characterAvatar`, `groupId`, `chatId`, `presetRef`), `main_api`, enabled extensions, storage engine, browser tab status, `bashPython` availability |
| `/character/catalog.json` | RO | Compact index of all characters (`avatar`, `name`, `tags`, `creator`, `version`, `date_added`) |
| `/character/current` | Symlink | Points to `/character/by-avatar/<avatar>` when a solo character is open |
| `/character/by-avatar/<avatar\|new>/card.json` | RW | Full hydrated V2 character card (`name`, `description`, `data.*`, `data.extensions.*`); writing `new/card.json` or a nonexistent `<stem>.png/card.json` creates a character; `mv` renames atomically; `rm -r` deletes via Trash-backed Undo |
| `/character/by-avatar/<avatar>/avatar.png` | RW (bin) | Character PNG avatar image; writing any supported image replaces the portrait while preserving embedded V2 card JSON |
| `/character/by-avatar/<avatar>/card-app/**` | RW | Per-character CardApp workspace files (text and binary; supports `mkdir`, `mv`, `rm -r`; rejects `.git`) |
| `/character/by-avatar/<avatar>/aux_worlds.json` | RW | Character auxiliary worldbooks (`{ "extraBooks": string[] }`, backed by `world_info.charLore`) |
| `/character/by-avatar/<avatar>/bound-presets/<name>.json` | RW | Character-bound OpenAI preset (`data.extensions.luker.chat_completion_preset.presets[]`) |
| `/character/by-avatar/<avatar>/bound-preset-state/<name>/<ns>.json` | RW | Preset State for character-bound preset `<name>` |
| `/character/by-avatar/<avatar>/state/<ns>.json` | RW | Character State per namespace |
| `/groups/{catalog.json,by-id/<id\|new>.json}` | RO / RW | Group catalog and per-group definitions (`new.json` creates a group; `rm` deletes atomically via Trash-backed Undo) |
| `/chats/recent.json` | RO | Most recently active chats sorted newest-first (`kind`, `avatar`/`group`, `chat`, `path`, `messages`, `size`, `lastMessageAt`, `sortTime`) |
| `/chats/by-character/<avatar>/<chat>/` & `/chats/by-group/<gid>/<chat>/` | RW | Headless multi-chat access (no active browser tab required): `metadata.json`, `floors.jsonl` [RW], `floors/<idx>.json` [RW], `state/`, `floor-state/`, `floor-state-logs/`, `memory-graph/` (plus `group.json` on group chats); supports `mkdir`, `mv` atomic rename, `rm -r` Trash-backed delete |
| `/chat/{metadata.json,group.json,floors.jsonl,floors/<idx>.json}` | RW | Active-chat shortcut; `floors.jsonl` accepts NDJSON rewrites and `floors/<idx>.json` allows deleting any floor index |
| `/chat/state/<ns>.json`, `/chat/floor-state/<ns>.json`, `/chat/floor-state-logs/<ns>.json` | RW | Plain Chat State, replayed Floor State snapshot, and raw `<ns>__floor_log` `{ version, commits[] }` log |
| `/preset/current.json` | Symlink | Active preset: `/preset/<apiId>/<name>.json` (global) or `/character/by-avatar/<avatar>/bound-presets/<name>.json` (character-bound) |
| `/preset/<apiId>/<name>.json` | RW | Global preset (`apiId`: `openai`, `textgenerationwebui`, `kobold`, `novel`, `instruct`, `context`, `sysprompt`, `reasoning`) |
| `/preset/state/<apiId>/<name>/<ns>.json` | RW | Global Preset State per namespace (excludes character-bound `__lc__.*` keys) |
| `/worldbooks/bound.json` & `/worldbooks/bound/` | RO | Active chat worldbook resolution order & symlinks -> `../all/<book>` |
| `/worldbooks/all/<book>/{book.json,meta.json,entries/<uid\|new>.json}` | RW | Full book, top-level metadata/extensions, and per-entry files (`new.json` allocates next integer `uid`; `mv /worldbooks/all/<old> /worldbooks/all/<new>` renames atomically with bindings) |
| `/themes/active.json` | RW | Active theme pointer `{ name, source, key }` (writing activates the theme immediately in live UI) |
| `/themes/builtin/<name>/{theme.json,custom.css}` | RO | Built-in themes (read-only; `cp -r` into `/themes/user/<new>` to derive an editable copy) |
| `/themes/user/<name>/{theme.json,custom.css}` | RW | User themes with split `theme.json` tokens/palettes and `custom.css` (`mkdir`, `cp -r`, `mv`, `rm -r`) |
| `/assets/fonts/{catalog.json,<file>}` | RO / RW (bin) | Custom font library; `cp /attachments/<font>.woff2 /assets/fonts/<font>.woff2` validates magic bytes and registers the font immediately (`mv` renames display name, `rm` deletes) |
| `/assets/{backgrounds,avatars,sprites}/...` | RW (bin) | Background images (nested folders supported), user/persona avatars, and character expression sprites (`sprites/<char>/<file>`) |
| `/settings/{power_user,chat_completion,connections,generation,world_info,world_info_global_select,world_info_char_lore,tags,persona,global_variables}.json` | RW | Core user settings slices (`connections.json` never exposes raw `secrets.json`) |
| `/settings/{moving_ui,comfy-workflows,quick_replies}/<name>.json` | RW | MovingUI layout presets, ComfyUI workflow JSON definitions, and Quick Reply sets |
| `/settings/regex/{allowlist,global,character,preset}.json` & `plugin.json` | RW / RO | Regex execution gates, scoped script arrays (plus `<scope>/<id>.json`), and live plugin providers |
| `/settings/extensions/<ext_key>.json` | RW | Per-extension `extension_settings.<ext_key>` (first-party & third-party; creating a file initializes the key) |
| `/settings/global-state/<ns>.json` | RW | Global State per namespace |
| `/memory-graph/{overview.json,nodes/<id>.json,edges.json}` | RO / RW | Active chat Memory Graph summary, nodes, and edges (headless per-chat view also available under `/chats/.../memory-graph/`) |
| `/skills/<scope>/<name>/...` | RW | Unified skills across all 5 canonical scopes (`workbench`, `global`, `preset/<name>`, `orch-preset/<mode>/<name>`, `character/<avatar>`) |
| `/admin/config.yaml` | RW (admin) | Server `config.yaml` (admin or single-user mode only; safety-validated and live-reloaded on write) |
| `/runtime/{requests,logs,prompt,perf,docs,code}/...` | RO | Request inspector, server/frontend logs, prompt budget & WI trace, performance report, official docs, live source tree (`code/{scripts,public,server [admin],user-extensions}`) |
| `/attachments/<name>` | RO | Session-scoped files and images attached by the user in the active Workbench conversation |
| `/scratch/...` (symlink `/tmp`) | RW | Ephemeral per-session workspace & spilled outputs; excluded from Undo ledger |

## Mandatory Write-Through Invariants

- **Never truncate `.json` mounts in place**: shell redirection (`jq . f.json > f.json`) and Python `open(f, "w")` open `f.json` at 0 bytes and trigger `EINVAL`. Write intermediate output to `/scratch/tmp.json` then `cp /scratch/tmp.json f.json`, or use `wb_edit` / `wb_write`.
- **Single-truth paths**: edit primary worldbook on `card.json` (`data.extensions.world`), auxiliary worldbooks on `aux_worlds.json`, character-bound presets on `bound-presets/<name>.json`, and CardApp files under `card-app/`.
- **Built-in themes are read-only**: copy `/themes/builtin/<name>` to `/themes/user/<new>` before editing colors or CSS, then write `/themes/active.json` to switch.
- **Preset `prompts` & `prompt_order` coherence**: writing a preset automatically syncs `prompt_order` group `character_id: 100001` for added/removed `prompts[]` entries.
- **Worldbook field canonicalization**: writes normalize `enabled` -> `disable: !enabled` and snake_case recursion/logic aliases into canonical camelCase; `entries/new.json` allocates the next free integer `uid`.
- **Floor State vs Floor State Logs**: normal state edits write `/chat/floor-state/<ns>.json` (appends commit onto `<ns>__floor_log` at tail); surgical commit history repair writes `/chat/floor-state-logs/<ns>.json` directly. Never write raw `<ns>` under `/chat/state/` when `<ns>__floor_log` exists.
- **Trash-backed deletions**: `rm -r /character/by-avatar/<av>`, `rm -r /chats/.../<chat>`, and `rm /groups/by-id/<id>.json` stage atomic server Trash entries pinned to the turn ledger so Undo restores everything cleanly.
- **Security boundaries**: `secrets.json` is never mounted; `/admin/config.yaml`, `/runtime/logs/server.log`, and `/runtime/code/server/` return `EACCES` for non-admin users when `enableUserAccounts: true`; `/runtime/` is read-only (`EROFS`).

## Schema Reference Index

Read only the specific reference file needed for your task:

- [references/character-and-worldbook.md](references/character-and-worldbook.md) — Character V2 card fields, avatar swap, CardApp tree, `aux_worlds.json`, `bound-presets/`, WorldBook entry schema, `position`/`selectiveLogic`/`role` enums.
- [references/themes-and-assets.md](references/themes-and-assets.md) — Themes JSON/CSS split, palettes, `/assets/` binary fonts/backgrounds/avatars/sprites, and `/admin/config.yaml`.
- [references/preset-and-connections.md](references/preset-and-connections.md) — OpenAI `prompts[]` & `prompt_order[]` (`100001`), `INJECTION_POSITION`, `chat_completion_sources`, Connection Manager profiles (`chat`/`embed`/`rerank`), Workbench AI slots.
- [references/state-and-variables.md](references/state-and-variables.md) — All 5 State kinds (`global`, `character`, `chat`, `floor`, `preset`), `<ns>__floor_log` & `floor-state-logs/`, multi-chat `floors.jsonl`, local/global variables, and `extra.var_ops` op-log.
- [references/regex-and-skills.md](references/regex-and-skills.md) — Regex script schema, `placement`/`substituteRegex` enums, `allowlist.json` gates, ReDoS pause & `allowSlow`, User Skill scopes & frontmatter.
- [references/first-party-subsystems.md](references/first-party-subsystems.md) — Memory Graph (`memory_graph`, `memory_lens.tagFilter`, persistent cutoff), Orchestrator (`single`/`loop`/`spec`/`agenda`/`director`), and Image Generation (`sd` / ComfyUI).
