# CLI & MCP Server

::: tip What `luker-cli` and MCP Do
`luker-cli` and its built-in stdio MCP server (`luker-cli mcp`) expose the same server-authoritative virtual filesystem, Page Bridge, and three-way TurnLedger undo used by [AI Assistant](/advanced/workbench/ai-assistant) to external AI coding harnesses (such as Claude Code, Codex, and OpenCode) and MCP-capable desktop clients—operating under the exact permissions of the authenticated Luker account.
:::

## Prerequisites & Installation

`luker-cli` requires Node.js 24 or newer and is distributed both as a lightweight standalone package and bundled inside the main Luker package:

- **Standalone CLI package** (recommended for remote, Docker, desktop app, or mobile Luker servers):
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # Or run on demand without global installation:
  npx -y @funnycups/luker-cli --help
  ```
- **Included with the main Luker package**: installing `@funnycups/luker` globally or running `npm link` inside a cloned repository exposes `luker-cli` alongside `luker` (or invoke `node src/cli/index.js --help` directly).

## Authentication & Security Model

`luker-cli` connects to a running Luker server over HTTP and supports three authentication paths depending on deployment mode:

### Local Single-User Mode

When the Luker server runs in single-user mode (`enableUserAccounts: false`) and the target URL resolves to loopback (`127.0.0.1`, `::1`, or `localhost`), `luker-cli` runs without a token by performing a standard `GET /csrf-token` handshake and carrying the session cookie alongside the `x-csrf-token` header on every request.

```bash
luker-cli env --url http://127.0.0.1:8000
```

Connecting to any non-loopback address without a token is rejected immediately on the client.

### Browser Device Authorization (RFC 8628 — Recommended for Remote & Multi-User)

Luker implements the standard **OAuth 2.0 Device Authorization Grant (RFC 8628)** with **RFC 8414** discovery at `/.well-known/oauth-authorization-server`. Approving in the browser mints a standard Personal Access Token under your logged-in account and saves it locally without ever displaying the secret in terminal output or LLM chat history.

- **Interactive terminal login** (single command — prints the link and verification code, then waits for browser approval):
  ```bash
  luker-cli auth login --url https://luker.example.com
  ```
- **Two-step non-interactive login** (for AI coding harnesses whose shell tool cannot stream a link while blocked):
  ```bash
  # Step 1: returns verificationUriComplete and userCode immediately (stores device_code locally with 0600 permissions)
  luker-cli auth login start --url https://luker.example.com --json

  # Open the link in your browser, confirm the code matches, and click Approve

  # Step 2: claims the issued token and writes ~/.config/luker/config.json (0600) without printing the secret
  luker-cli auth login finish --json
  ```

![Browser Device Authorization approval page displaying the verification code, client identity, account role, token label, and Approve or Deny controls](/images/cli-and-mcp/01-device-auth-approve.png)

![Browser Device Authorization completion state confirming the client has been authorized](/images/cli-and-mcp/02-device-auth-approved.png)

- **Third-party RFC 8628 clients**: Any external desktop app, script, or standard OAuth 2.0 Device Flow library can authenticate against Luker without pre-registration; see the full protocol specification in [Device Authorization & PAT API](/development/device-auth).

### Manual Personal Access Tokens (CI & Automation)

You can also issue or pass a Personal Access Token (`lkr_...`) directly:

1. Open **Account → API Tokens** in Luker and click **Create API Token**.
2. Enter a descriptive label and an optional expiration window in days, then copy the generated `lkr_...` token immediately (it is displayed once).
3. Authenticate `luker-cli`:
   ```bash
   luker-cli auth login --url https://luker.example.com --token lkr_...
   ```

![Account API Tokens panel listing active tokens with creation timestamps, expiration dates, Create API Token, and per-token Revoke buttons](/images/cli-and-mcp/03-account-api-tokens.png)

Credentials are stored in `~/.config/luker/config.json` with `0600` file permissions. You can also supply `LUKER_URL` and `LUKER_TOKEN` as environment variables or `--url` / `--token` flags per command.

- **Independent lifecycle**: Personal Access Tokens (whether created manually or via Device Authorization) stay valid across browser password changes and "log out all sessions" actions. A token stops working when explicitly revoked under **Account → API Tokens**, when it expires, or when the owning account is disabled or deleted.
- **Token management commands**:
  ```bash
  luker-cli auth status
  luker-cli auth token list
  luker-cli auth token create --label "codex-workstation" --expires-in-days 90
  luker-cli auth token revoke <tokenId>
  luker-cli auth logout
  ```

## CLI Command Reference

All commands accept `--url`, `--token`, `--turn <turnId>`, `--tab <tabId>`, `--session <sessionId>`, and `--json`.

### Environment & Skill Discovery

Inspect server connectivity, active browser tab pointers, enabled extensions, and admin status first:

```bash
luker-cli env --json
```

Discover and read built-in workbench skills, user skills, and skills declared by enabled extensions:

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
```

Install the built-in harness skill into local AI coding harnesses so external agents automatically know how to run RFC 8628 login and VFS primitives:

```bash
# Installs into ~/.agents/skills/luker-cli/SKILL.md by default
luker-cli skill install

# Or choose a specific target (agents | claude | codex | opencode | project | all) or --dir
luker-cli skill install --target all

# Or install directly from GitHub via the open Agent Skills CLI:
npx skills add funnycups/Luker

# Or print the raw SKILL.md to stdout:
luker-cli skill export-harness
```

### Virtual Filesystem Primitives

Prefer virtual filesystem commands over editing files under `data/` directly while Luker is running. Every write validates schemas across filesystem, SQLite, MySQL, and PostgreSQL storage backends, triggers live browser rehydration, and integrates with TurnLedger undo.

| Command | Purpose |
|---------|---------|
| `luker-cli ls [path] [-r]` | List directory entries under LukerVfs (default `/`) |
| `luker-cli stat <path>` | Show file or directory metadata |
| `luker-cli read <path>` (`cat`) | Read numbered lines (`--offset`, `--limit`) or unmodified bytes (`--raw`) |
| `luker-cli write <path> [content]` | Create or overwrite a UTF-8 file from argument, `--file`, or `stdin` (or `--delete`) |
| `luker-cli edit <path>` | Exact anchor string replacement (`--old`, `--new`, `--replace-all`, or `--edits-file`) |
| `luker-cli rm <path> [-r] [-f]` | Delete a file or directory |
| `luker-cli mv <src> <dest>` | Move or atomically rename a VFS resource |
| `luker-cli mkdir <path> [-p]` | Create a directory |
| `luker-cli cp <src> <dest> [-r]` | Copy binary files or entire directory trees between local host, `vfs:/...`, and `-` (`stdin`/`stdout`) |
| `luker-cli bash [command]` | Execute a sandboxed Bash pipeline (`rg`, `grep`, `jq`, `sed`, `awk`, `find`, `diff`) directly on the server |

Examples:

```bash
# Push a local CardApp directory or binary avatar into Luker
luker-cli cp -r ./my-cardapp vfs:/characters/by-avatar/hero.png/cardapp
luker-cli cp ./portrait.png vfs:/characters/by-avatar/hero.png/avatar.png

# Run cross-resource search on the server via stdin to avoid nested quoting
luker-cli bash <<'EOF'
rg -n "Silver Birch" /worldbooks/all /character/by-avatar
EOF
```

### Safe Transactions & Three-Way Undo

Wrap multi-file edits inside a TurnLedger transaction to inspect unified diffs and roll back changes without clobbering newer independent edits:

```bash
export LUKER_TURN_ID="$(luker-cli tx begin --json | jq -r .turnId)"

luker-cli edit /settings/global_variables.json \
  --old '"chapter": "1"' \
  --new '"chapter": "2"'

luker-cli tx commit "$LUKER_TURN_ID"
luker-cli tx diff "$LUKER_TURN_ID"

# Revert the entire turn or specific resourceIds:
luker-cli undo "$LUKER_TURN_ID"
```

Use `luker-cli tx list` to list recorded turns.

### Live Browser Page Bridge & REST Passthrough

When a browser tab is connected (`pageConnected: true` in `luker-cli env`), invoke Page Bridge actions directly:

```bash
# Dry-run prompt assembly without calling an upstream LLM
luker-cli page prompt_simulate

# Capture a live viewport screenshot to a local file
luker-cli page app_capture --out ./shot.jpg

# Call an extension's registered runtime API inside the live tab
luker-cli page app_evaluate --file ./inspect-graph.js
```

For endpoints that do not map to a VFS path (such as chat branching/splitting/merging, tokenizers, Data Maid, Trash restoration, backups, generation abort, or administrator heap capture), use `luker-cli api`:

```bash
luker-cli api GET /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl"}' -o ./chat.jsonl
```

### Diagnostic Shortcuts

| Command | Description |
|---------|-------------|
| `luker-cli logs [frontend\|server] [-n N]` | Read recent frontend console logs or administrator-only server logs |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | Inspect captured LLM requests (`requestId` defaults to `latest`) |
| `luker-cli perf frontend [--profile <ms>]` | Read a live browser performance snapshot or run the frontend Self-Profiler |
| `luker-cli perf backend` | Read administrator-only server process, storage engine, and memory diagnostics |
| `luker-cli perf heap [-o file.heapsnapshot]` | Trigger an administrator-only Node.js heap capture and download the snapshot |

## MCP Server

Clients that do not expose a local shell can connect to Luker over the Model Context Protocol using `luker-cli mcp`.

### Printing Client Configuration

Generate a ready-to-paste `mcpServers` block:

```bash
# Local single-user or already logged-in via `luker-cli auth login`
luker-cli mcp print-config

# Zero-install npx snippet using the lightweight @funnycups/luker-cli package
luker-cli mcp print-config --npx

# Remote or multi-user with explicit environment variables
luker-cli mcp print-config --url https://luker.example.com --include-env
```

Example output:

```json
{
  "mcpServers": {
    "luker": {
      "command": "luker-cli",
      "args": ["mcp"],
      "env": {
        "LUKER_URL": "https://luker.example.com",
        "LUKER_TOKEN": "<your-lkr-token>"
      }
    }
  }
}
```

Paste the snippet into your MCP client configuration file (for example Claude Desktop, Cursor, Windsurf, or another MCP-compatible host).

### Exposed Tools & Resources

The stdio MCP server exposes seven primitive tools sharing the same client SDK as `luker-cli`:

| Tool | Capabilities |
|------|--------------|
| `luker_vfs_read` | `read` numbered text slices, `list` directories (optionally recursive), or `stat` paths |
| `luker_vfs_edit` | Exact single or ordered-batch anchor replacement with diff hunk or structured anchor-miss diagnostics |
| `luker_vfs_write` | `write` UTF-8 text, `write_base64` binary payloads, `delete`, `mv`, or `mkdir` |
| `luker_vfs_bash` | Server-side sandboxed Bash pipeline execution over LukerVfs and `/scratch` |
| `luker_page_action` | Live browser Page Bridge actions (`app_capture` returns an MCP image content block alongside metadata) |
| `luker_api` | Authenticated `/api/*` HTTP passthrough with the account's exact permissions |
| `luker_turn` | TurnLedger lifecycle (`begin`, `list`, `summary`, `finalize`, `revert`) |

Read-only MCP resources:

- `luker://env` — runtime environment, active browser tab pointers, enabled extensions, and admin status
- `luker://skills/index` — compact index of all user, workbench, and enabled extension skills
- `luker://skills/{path}` — read any skill document or reference file under `/skills/`

## Multi-User & Administrator Boundaries

`luker-cli` and `luker-cli mcp` enforce the same server-side access controls as browser sessions:

- **Account-scoped data**: Every virtual filesystem read/write, captured request list, active generation list, and frontend log query is isolated to the authenticated user handle.
- **Administrator-only backend diagnostics**: Under multi-user mode (`enableUserAccounts: true`), regular users receive `403` / `EACCES` (and entries are hidden from directory listings) for `/runtime/perf/server.json`, `/runtime/logs/server.log`, `/runtime/code/server/`, `/admin/config.yaml`, and `/api/debug/capture/*`; `/env.json` also omits `storageEngine` for non-admin accounts. In single-user mode, the sole local user holds administrator access.

## Related Pages

- [AI Assistant](/advanced/workbench/ai-assistant) — built-in diagnostic and authoring agent inside Workbench
- [Workbench Overview & Setup](/advanced/workbench/) — Change history, Undo, and Workbench settings
- [Skills](/advanced/skills/) — authoring and managing reusable skills across scopes
- [Frontend Plugin Development](/development/frontend-plugin) — declaring plugin `skills` in `manifest.json` and subscribing to `VFS_MUTATED`
- [Server Plugin Development](/development/server-plugin) — accessing server-side `context.ai` VFS services from backend plugins
- [Device Authorization & PAT API](/development/device-auth) — RFC 8628 / RFC 8414 protocol specification for third-party external clients
