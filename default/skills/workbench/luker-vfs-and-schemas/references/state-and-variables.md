# State System, Variables & Variable Op-Log Reference

## Five Luker State Flavors

All persistent state namespaces are enumerable and mounted in `LukerVfs` without field whitelists:

| Kind | Scope | VFS Path | Backing Storage |
|---|---|---|---|
| **Global State** | User-wide across all characters & chats | `/settings/global-state/<namespace>.json` | `NamedDocRepo` (`globalStates`) |
| **Character State** | Per character avatar across all chats | `/character/by-avatar/<avatar>/state/<namespace>.json` | Character state sidecar |
| **Preset State (Global)** | Per global preset `(apiId, name)` | `/preset/state/<apiId>/<name>/<namespace>.json` | `PresetRepo` state |
| **Preset State (Character-bound)** | Per character-bound preset `(avatar, name)` | `/character/by-avatar/<avatar>/bound-preset-state/<name>/<namespace>.json` | `PresetRepo` (`__lc__.*` key) |
| **Plain Chat State** | Per chat file, not tied to swipes/floors | `/chat/state/<namespace>.json` | `ChatRepo` state |
| **Floor State** | Per chat file, versioned by `(floor, swipeId)` | `/chat/floor-state/<namespace>.json` | `ChatRepo` `<namespace>__floor_log` |

## Floor State Contract (`<ns>__floor_log`)

- Backing log namespace suffix is always `__floor_log` (`LOG_SUFFIX = '__floor_log'`).
- Reading `/chat/floor-state/<ns>.json` replays surviving commits in `<ns>__floor_log` filtered against the active chat's current `(floor, swipe_id)` map up to the chat tail.
- Writing `/chat/floor-state/<ns>.json` computes minimal RFC 6902 patch ops against the current replayed snapshot and appends a commit strictly onto `<ns>__floor_log` at the active tail `(floor, swipeId)`.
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
