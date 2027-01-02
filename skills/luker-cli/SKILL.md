---
name: luker-cli
description: Operate a running Luker server via luker-cli (RFC 8628 browser device auth, VFS primitives, binary/directory cp, server-side bash pushdown, TurnLedger undo, browser Page Bridge actions, and full REST API).
---

# Operating Luker via `luker-cli`

Use `luker-cli` to inspect, create, edit, debug, and profile data on a running Luker server with the exact permissions of the authenticated account.

## Availability & First-Time Authentication

1. Verify `luker-cli` is installed (`luker-cli --help`). If missing, ask the user to install the lightweight CLI package (`npm i -g @funnycups/luker-cli`) or invoke it directly via `npx -y @funnycups/luker-cli ...`.
2. Check connectivity, versions, installed skill status, active browser tab pointers, and admin status:
   ```bash
   luker-cli env --json
   ```
   If `cliUpdateAvailable` is `true`, ask the user to update (`npm i -g @funnycups/luker-cli`). If `outdatedSkills` is non-empty, refresh the installed harness skill (`luker-cli skill install --target all` or `--target project`).
3. **If authentication is required** (remote server, multi-user account, or `401` response) — do **not** ask the user to paste a password or manually copy a token into chat. Use the two-step RFC 8628 Device Authorization flow so the user approves with a single browser click and the token never enters LLM context:
   ```bash
   luker-cli auth login start --url <SERVER_URL> --json
   ```
   - Send `verificationUriComplete` and `userCode` to the user and ask them to open the link, confirm the code matches, and click **Approve**.
   - Once the user confirms approval, complete login (writes the Personal Access Token to `~/.config/luker/config.json` with `0600` permissions without printing the secret; returns exit code `2` while still pending, or pass `--wait` to block until resolved):
     ```bash
     luker-cli auth login finish --json
     ```
   - Local single-user loopback servers (`http://127.0.0.1:8000` with `enableUserAccounts: false`) authenticate automatically via CSRF handshake without a token.
   - For CI or pre-provisioned automation, override credentials per invocation with `--token` / `LUKER_TOKEN`, isolate config files with `LUKER_CONFIG_PATH`, or store a token with `luker-cli auth login --url <URL> --token <lkr_...>`.
   - If the server sits behind Cloudflare Access or another reverse-proxy auth layer, pass proxy headers via repeatable `-H "Name: Value"` / `--header` or `LUKER_HEADERS` (JSON object, e.g. `{"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}`). Explicit `-H` headers supplied to `auth login` (including `start` → `finish`) are persisted alongside credentials with `0600` permissions and scoped to the saved origin (use `--clear-headers` to clear/replace saved headers without logging out), while `LUKER_HEADERS` applies per-invocation without being written to disk. Custom headers are never forwarded across cross-origin redirects; never ask the user to paste secrets into chat if they can set `LUKER_HEADERS` or run `luker-cli auth login` locally.
4. Discover domain and enabled extension skills before editing unfamiliar schemas:
   ```bash
   luker-cli skill list
   luker-cli skill read luker-vfs-and-schemas
   luker-cli skill read luker-vfs-and-schemas references/character-and-worldbook.md
   ```

## Choosing the Right Primitive

- **Read vs. stream raw files**:
  - `luker-cli read <path>` prints 1-based line numbers (`1 | ...`) and prepends a `[path | lines X-Y of Z]` header when sliced; use `--offset` / `--limit` for paging or `--raw` for unmodified bytes.
  - `luker-cli cat <path>` streams raw unmodified bytes directly to stdout (pipe straight into `jq`, `rg`, or redirection).
- **Inspect & edit persistent data** (characters, CardApps, worldbooks, chats, all 5 State flavors, presets, themes, settings, skills, Memory Graph, Orchestrator configs): use VFS primitives (`ls`, `stat`, `read`, `cat`, `edit`, `write`, `mv`, `rm`, `mkdir`) so writes validate across all storage engines, hot-refresh open browser tabs, and support TurnLedger undo.
  - Writing to `/worldbooks/all/<new_book>/entries/new.json` automatically creates the worldbook and initializes `meta.json`.
  - Character V3 `card.json` mirrors several fields at both top level and `data.*` (`name`, `description`, `personality`, `scenario`, `first_mes`, `mes_example`, `tags`); when using `edit`, pass `--replace-all` or include surrounding JSON indentation context to avoid `multiple_matches`.
- **Sync local host files & directories** (avatars, fonts, sprites, CardApp trees, local JSON exports): use `luker-cli cp` with `vfs:/...` paths (`-r` for directories, `-` for stdin/stdout; trailing `/` or existing target directories append the source basename).
- **Cross-resource search or remote query pushdown**: use `luker-cli bash` (prefer stdin/heredoc to avoid nested shell quoting; search `/worldbooks/all/*/entries` to avoid duplicate hits against aggregated `book.json`). When `luker-cli env --json` reports `bashPython: true`, sandboxed CPython 3.13 (`python3` stdlib) is available inside `luker-cli bash` for complex server-side JSON/JSONL/regex transforms without round-tripping large files over the network:
  ```bash
  luker-cli bash <<'EOF'
  rg -n "keyword" /worldbooks/all/*/entries /character/by-avatar
  EOF
  ```
- **Live browser actions & plugin runtime APIs** (when `pageConnected: true`): use `luker-cli page <action>` (`luker-cli page --help` lists all actions and param shapes, including `app_snapshot`, `app_interact`, `app_capture --out shot.jpg`, `app_evaluate --file script.js`, `prompt_simulate`, `regex_test`, `perf_report`). Read the relevant extension skill first to see its `Luker.getContext().getExtensionApi('<id>')` methods.
- **Endpoints without a VFS file** (chat branch/split/merge, character PNG/CHARX import-export, tokenizers, Data Maid, Trash restore, backups, generation abort, backend heap snapshots): use `luker-cli api <METHOD> <path>` (`-d` parses JSON strictly unless `--raw-body` or a non-JSON `Content-Type` header is set).
- **Diagnostics shortcuts**: `luker-cli logs [server|frontend] -n <N>`, `luker-cli inspect [list|show|messages|tools|reply]`, `luker-cli perf [frontend|backend|heap]`.

## Mapping Workbench Skill Tool Names to `luker-cli`

Server-hosted skills under `/skills/workbench/` and `/skills/extensions/` share schemas with Luker's built-in Workbench and may mention `wb_*` tool names. Translate them directly:

| Workbench skill name | `luker-cli` command |
|---|---|
| `wb_read` | `luker-cli read <path>` (or `luker-cli cat <path>` for raw bytes) |
| `wb_edit` | `luker-cli edit <path> --old ... --new ... [--replace-all]` |
| `wb_write` | `luker-cli write <path> ...` |
| `wb_bash` | `luker-cli bash <<'EOF' ... EOF` |
| `wb_app_snapshot` / `wb_app_interact` | `luker-cli page app_snapshot` / `luker-cli page app_interact -p '...'` |
| `wb_app_capture` | `luker-cli page app_capture --out <file.jpg>` |
| `wb_app_evaluate` | `luker-cli page app_evaluate --file <script.js>` (or `-p '{"code":"..."}'`) |
| `wb_prompt_simulate` / `wb_regex_test` | `luker-cli page prompt_simulate -p '...'` / `luker-cli page regex_test -p '...'` |
| `wb_perf_report` | `luker-cli perf frontend` |

## Reviewing Diffs & Undo (TurnLedger)

Every persistent VFS mutation (`edit`, `write`, `cp`, `rm`, `mv`, `mkdir`, or a `bash` command that modifies persistent files) automatically records an undoable TurnLedger turn and returns its `turnId`. Multiple writes inside a single `luker-cli bash` invocation or a recursive `luker-cli cp -r` directory upload are grouped into one atomic turn automatically, and all turns appear live in **Workbench → Change history**.

```bash
# List recent recorded turns
luker-cli tx list

# Inspect the unified diff of a turn returned by a write operation
luker-cli tx diff <turnId>

# Revert a turn via 3-way merge (or pass --resource to revert specific items)
luker-cli undo <turnId>
```

## Avoid

- Never edit Luker's on-disk `data/` files or SQLite database directly while the server is running; always talk to the running server via `luker-cli`.
- Never truncate VFS JSON files in place inside `luker-cli bash` (`jq . f.json > f.json` or Python `open(path, "w")`); write to `/scratch/` first then `cp` to the target, or use `luker-cli edit` / `luker-cli write`.
- Never use `page app_evaluate` to mutate persistent data (`characters`, `chat`, `extensionSettings`) in memory when a VFS path exists.
- Respect multi-user boundaries: backend server diagnostics (`/runtime/perf/server.json`, `/runtime/logs/server.log`, `/runtime/code/server/`, `/admin/config.yaml`, `/api/debug/capture/*`) require admin or single-user privileges.
