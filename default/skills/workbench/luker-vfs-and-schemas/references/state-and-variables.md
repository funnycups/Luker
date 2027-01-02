# State System, Variables & Variable Op-Log Reference

## Five Luker State Flavors

All persistent state namespaces are enumerable and mounted in `LukerVfs` without field whitelists:

| Kind | Scope | VFS Path | Backing Storage |
|---|---|---|---|
| **Global State** | User-wide across all characters & chats | `/settings/global-state/<namespace>.json` | `NamedDocRepo` (`globalStates`) |
| **Character State** | Per character avatar across all chats | `/character/by-avatar/<avatar>/state/<namespace>.json` | `CharacterRepo` state |
| **Preset State (Global)** | Per global preset `(apiId, name)` | `/preset/state/<apiId>/<name>/<namespace>.json` | `PresetRepo` state |
| **Preset State (Character-bound)** | Per character-bound preset `(avatar, name)` | `/character/by-avatar/<avatar>/bound-preset-state/<name>/<namespace>.json` | `PresetRepo` (`__lc__.*` key) |
| **Plain Chat State** | Per chat file, not tied to swipes/floors | `/chat/state/<namespace>.json` (or `/chats/.../state/<ns>.json`) | `ChatRepo` state |
| **Floor State (Replayed)** | Per chat file, versioned by `(floor, swipeId)` | `/chat/floor-state/<namespace>.json` (or `/chats/.../floor-state/<ns>.json`) | `ChatRepo` `<namespace>__floor_log` |
| **Floor State Raw Log** | Raw commit log `{ version, commits[] }` | `/chat/floor-state-logs/<namespace>.json` (or `/chats/.../floor-state-logs/<ns>.json`) | `ChatRepo` `<namespace>__floor_log` |

## Headless Multi-Chat & Groups Paths

- `/groups/catalog.json` [RO] and `/groups/by-id/<id|new>.json` [RW]: list, create, edit, or Trash-delete groups without an open browser tab.
- `/chats/recent.json` [RO]: recently active solo and group chats sorted newest-first (`kind`, `avatar`/`group`, `chat`, `path`, `messages`, `size`, `lastMessageAt`, `sortTime`).
- `/chats/by-character/<avatar>/<chat>/` and `/chats/by-group/<groupId>/<chat>/`: full headless chat tree (`metadata.json`, `floors.jsonl`, `floors/<idx>.json`, `state/`, `floor-state/`, `floor-state-logs/`, `memory-graph/`, plus `group.json` for group chats). Supports `mkdir` to create an empty chat, `mv` to rename atomically within the same character/group, and `rm -r` for Trash-backed deletion.
- `/chat/` remains a shortcut to the currently open chat when a browser tab is active.
- **Writable `floors.jsonl` & arbitrary floor deletion**: writing NDJSON lines to `floors.jsonl` replaces the chat body (synthetic `index` keys are stripped automatically, and per-floor TurnLedger Undo records are emitted). `rm .../floors/<idx>.json` splices out any floor index (including middle floors) with full Undo; note that deleting a middle floor shifts later floor indices and may require adjusting commits in `floor-state-logs/<ns>.json` if floor-bound state is used.

## Floor State Contract (`<ns>__floor_log`)

- Backing log namespace suffix is always `__floor_log` (`LOG_SUFFIX = '__floor_log'`).
- Reading `floor-state/<ns>.json` replays surviving commits in `<ns>__floor_log` filtered against the chat's current `(floor, swipe_id)` map up to the chat tail.
- Writing `floor-state/<ns>.json` computes minimal RFC 6902 patch ops against the current replayed snapshot and appends a commit strictly onto `<ns>__floor_log` at the active tail `(floor, swipeId)`.
- Reading or writing `floor-state-logs/<ns>.json` accesses the raw `{ version, commits: [{ floor, swipeId, patches }] }` structure directly for surgical repair of corrupted historical commits or floor-index realignment (and triggers Memory Graph reload when `ns === "memory_graph"`).
- **Hard invariants**:
  - Writing `/chat/floor-state/<ns>.json` on an empty chat (`chat.length === 0`) fails with `EINVAL` because floor commits require at least one floor.
  - `/chat/state/` hides `*__floor_log` namespaces and rejects writes to `/chat/state/<ns>.json` whenever `<ns>__floor_log` exists (`EINVAL`, redirecting to `/chat/floor-state/<ns>.json`).
  - Never create a raw `<ns>` chat-state doc alongside `<ns>__floor_log`; `floor-state.js` treats stray raw docs as legacy migration data and quarantines them into `<ns>__orphans`.
  - On structural chat events (message delete, swipe switch, swipe delete, branch creation), core settles all registered FloorState instances before emitting events.

## Chat & Global Variables

| Scope | VFS Path | Storage Field |
|---|---|---|
| **Global variables** | `/settings/global_variables.json` | `settings.variables.global` |
| **Chat-local variables** | `/chat/metadata.json` (`variables` key) | `chat_metadata.variables` |
| **Per-floor message records** | `/chat/floors/<index>.json` (scan via `/chat/floors.jsonl`) | `chat[index]` (`{ name, is_user, is_system, mes, swipes, swipe_id, swipe_info, extra }`) |

### Side-Effect Variable Op-Log (`extra.var_ops`)

`public/scripts/variable-op-log/` tracks chat-local variable mutations per floor & swipe so swiping or deleting messages rebuilds `chat_metadata.variables` cleanly:

- Recognized canonical ops recorded in `chat[index].extra.var_ops[]` (and mirrored into `swipe_info[swipe_id].extra.var_ops`):
  - `setvar` (`{{setvar::name::value}}`)
  - `addvar` (`{{addvar::name::value}}`)
  - `incvar` (`{{incvar::name}}`)
  - `decvar` (`{{decvar::name}}`)
  - `deletevar` (`{{deletevar::name}}`)
  - `pushvar` (`{{pushvar::name::value}}`)
  - `popvar` (`{{popvar::name}}`)
- Shorthand local mutations (`{{.name = v}}`, `+=`, `-=`, `++`, `--`, `||=`, `??=`) normalize into those seven canonical ops before recording. Dotted keys address nested paths (`key` = root, `path` = dotted remainder).
- **Exclusions**: global variable macros (`{{setglobalvar}}`, `{{addglobalvar}}`, `$` shorthand) mutate `/settings/global_variables.json` directly and are NOT tracked in `extra.var_ops`.
- Pure reads (`{{getvar::...}}`, `{{.x}}`, comparisons `==`, `!=`, `<`, `>`, `||`, `??`) produce no `var_ops`.

## Debugging Drift Checklist

1. Check `/chat/metadata.json` (`variables`) vs the last few floors' `extra.var_ops` in `/chat/floors/<idx>.json`.
2. Verify `swipe_id` matches `swipe_info[swipe_id].extra.var_ops` when editing a floor manually.
3. For Floor State plugins (such as `memory_graph`), inspect `/chat/floor-state/<ns>.json` and check if non-floor metadata lives in a separate `<ns>__meta` plain chat-state namespace.
