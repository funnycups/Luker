# CLI & MCP Server

::: tip What `luker-cli` and MCP Do
`luker-cli` and its built-in MCP server connect external AI tools such as Claude Code, Codex, OpenCode, Cursor, and Claude Desktop directly to your running Luker instance to author or edit character cards and world books, debug prompts and regex scripts, inspect chats and live pages, and revert any change on demand.
:::

::: quick
## Step 1: Check Prerequisites and Pick Your Setup Path {#quick-choose}

Make sure Node.js 24 or newer is installed on your machine and Luker is running, then follow the path for your AI client:

- **Terminal AI coding agents** (Claude Code, Codex, OpenCode): follow **Path A** below.
- **Desktop or IDE MCP clients** (Claude Desktop, Cursor, Windsurf): follow **Path B** below.

## Step 2: Path A — Connect Claude Code, Codex, or OpenCode {#quick-harness}

1. Install `luker-cli` and its built-in skill so your AI automatically knows how to authenticate and work with Luker:

```bash
npm install -g @funnycups/luker-cli
luker-cli skill install --target all
```

2. Open your AI tool and give it your Luker URL and task in plain language, for example:

```text
Connect to my Luker server at http://127.0.0.1:8000, inspect the active character card and bound world book, and list any entries with conflicting trigger keywords.
```

```text
Connect to my Luker server at https://luker.example.com, create a character card named "Starport Archivist" with a bound world book inside a transaction, and show me the diff summary when finished.
```

3. Complete first-time sign-in:
   - Local single-user Luker connects automatically.
   - For remote or multi-user Luker, your AI sends an authorization link and verification code. Open the link in your browser, confirm the code matches, click **Approve**, and reply to the AI to continue.

![Browser Device Authorization approval page displaying the verification code, client name, account role, token label, expiration input, and Deny and Approve buttons](/images/cli-and-mcp/01-device-auth-approve.png)

## Step 3: Path B — Connect Claude Desktop, Cursor, or Windsurf {#quick-mcp}

1. For remote or multi-user Luker, sign in once in a terminal and click **Approve** in your browser (skip this step for local single-user Luker):

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. Add the MCP server entry to your client configuration:
   - **Claude Desktop**: open **Settings → Developer → Edit Config** (`claude_desktop_config.json`).
   - **Cursor**: open **Settings → MCP** and add the server configuration.
   - **Windsurf**: paste the server configuration in your MCP settings.

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

3. Restart the client and talk to your AI directly, for example:

```text
Check my current Luker environment and latest prompt log, and explain why the "Sunken Watchtower" world book entry did not trigger.
```

## Step 4: Review, Undo, and Manage Access {#quick-undo}

1. Open Luker browser tabs refresh live whenever the AI saves changes.
2. Ask the AI to undo its last transaction, or open **Workbench → Change history** in Luker to revert individual changes across page reloads.
3. Open **User Settings → Account → API Tokens** and click **Revoke** anytime to disconnect an external tool.

![Account API Tokens panel listing active tokens with creation timestamps, expiration dates, Create API Token, and per-token Revoke buttons](/images/cli-and-mcp/03-account-api-tokens.png)
:::

::: full
`luker-cli` and its built-in stdio MCP server (`luker-cli mcp`) expose the same data operations, live browser actions, and undoable transactions used by [AI Assistant](/advanced/workbench/ai-assistant) to external AI tools. Edits saved through `luker-cli` or MCP refresh open Luker tabs immediately and appear under **Workbench → Change history**.

## Installation

`luker-cli` requires Node.js 24 or newer:

- **Standalone lightweight package** for connecting to remote, Docker, desktop, or mobile Luker servers:
  ```bash
  npm install -g @funnycups/luker-cli
  luker-cli --help
  # Or run on demand without global installation:
  npx -y @funnycups/luker-cli --help
  ```
- **Included with the main Luker package**: installing `@funnycups/luker` globally or running `npm link` inside a cloned repository exposes `luker-cli` directly.

## Connecting External AI Tools

### Claude Code, Codex, and OpenCode

For terminal-based AI coding agents, install `luker-cli` together with its bundled skill so the agent automatically knows how to sign in, locate Luker assets, and wrap edits in undoable transactions.

1. Install the CLI and skill:

```bash
npm install -g @funnycups/luker-cli

# Installs into ~/.agents/skills/ plus any detected Claude Code, Codex, or OpenCode skill directories
luker-cli skill install --target all

# Or target a single location: agents, claude, codex, opencode, project, or --dir
luker-cli skill install --target claude

# Or install directly from GitHub via the Agent Skills CLI
npx skills add funnycups/Luker
```

2. Talk to your AI agent in plain language. Local single-user Luker connects automatically; for remote or multi-user Luker, the AI starts browser authorization and sends you a link plus verification code. Open the link, confirm the code matches, click **Approve**, and reply to the AI to proceed.

Copy and adapt any of these prompts:

- **Diagnose a missed world book entry and prompt breakdown**:

```text
Connect to my Luker server at https://luker.example.com, inspect the latest prompt breakdown, run a dry-run prompt assembly, and explain why the "Sunken Watchtower" world book entry did not activate.
```

- **Create a character card and bound world book inside an undoable transaction**:

```text
Create a new character card named "Starport Archivist" in Luker along with a bound world book, group all edits into a single transaction, and show me the diff summary when done.
```

- **Capture a live screenshot and frontend performance report**:

```text
Inspect my open Luker browser tab, capture a screenshot and a frontend performance snapshot, and identify which regex script or extension is causing input lag.
```

- **Sync a local CardApp directory and verify rendering**:

```text
Upload ./my-cardapp into the CardApp directory for Seraphina.png in Luker, then take a screenshot to verify the UI renders cleanly.
```

### Claude Desktop, Cursor, Windsurf, and Other MCP Clients

Clients without shell access connect over MCP via `luker-cli mcp`:

1. For remote or multi-user Luker, sign in once in a terminal and click **Approve** in your browser (skip this step for local single-user Luker):

```bash
npx -y @funnycups/luker-cli auth login --url https://luker.example.com
```

2. Add the MCP server snippet to your client configuration and restart the client:
   - **Claude Desktop**: **Settings → Developer → Edit Config** (`claude_desktop_config.json`).
   - **Cursor**: **Settings → MCP**.
   - **Windsurf**: MCP configuration panel.

```json
{
  "mcpServers": {
    "luker": {
      "command": "npx",
      "args": ["-y", "@funnycups/luker-cli", "mcp"]
    }
  }
}
```

When `luker-cli` is installed globally, you can print ready-to-paste configurations directly, or include explicit `LUKER_URL` and `LUKER_TOKEN` environment variables for headless setups:

```bash
luker-cli mcp print-config
luker-cli mcp print-config --npx
luker-cli mcp print-config --url https://luker.example.com --include-env
```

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

After restarting, the client exposes Luker tools and built-in skill documentation directly inside your conversation.

## Authentication & Credentials

### Local Single-User Mode

When Luker runs in single-user mode on a loopback address (`127.0.0.1`, `::1`, or `localhost`), `luker-cli` connects automatically without a token:

```bash
luker-cli env --url http://127.0.0.1:8000
```

Connecting to any remote address without credentials is rejected immediately on the client.

### Browser Authorization

Remote and multi-user Luker servers use browser device authorization. Clicking **Approve** mints a Personal Access Token for your logged-in account and saves it locally without printing the secret in terminal output or AI chat history:

```bash
# Interactive terminal login: prints the approval link and code, then waits for approval
luker-cli auth login --url https://luker.example.com

# Non-blocking flow for external AI agents: prints the approval link first, then claims credentials
luker-cli auth login start --url https://luker.example.com --json
luker-cli auth login finish --json
```

![Browser Device Authorization approval page displaying the verification code, client name, account role, token label, expiration input, and Deny and Approve buttons](/images/cli-and-mcp/01-device-auth-approve.png)

![Browser Device Authorization completion state confirming the client has been authorized](/images/cli-and-mcp/02-device-auth-approved.png)

To integrate third-party desktop apps, scripts, or custom clients with this login flow, see [Device Authorization & Personal Access Tokens](/development/device-auth).

### Manual API Tokens

For CI pipelines, scheduled scripts, or headless environments, create a `lkr_` Personal Access Token directly:

1. Open **User Settings → Account → API Tokens** in Luker and click **Create API Token**.
2. Enter a label and optional expiration in days, then copy the generated token immediately.
3. Save the credentials locally:

```bash
luker-cli auth login --url https://luker.example.com --token lkr_...
```

![Account API Tokens panel listing active tokens with creation timestamps, expiration dates, Create API Token, and per-token Revoke buttons](/images/cli-and-mcp/03-account-api-tokens.png)

Credentials are saved in `~/.config/luker/config.json` and can be overridden via `LUKER_URL`, `LUKER_TOKEN`, and `LUKER_HEADERS` environment variables or per-command `--url`, `--token`, and `-H` / `--header` flags. Personal Access Tokens stay active across browser password changes and session sign-outs; they stop working when revoked under **User Settings → Account → API Tokens**, when they expire, when account data is reset, or when the account is disabled or deleted.

### Reverse Proxy & Cloudflare Access Headers

When Luker is deployed behind Cloudflare Access (Service Tokens) or another reverse-proxy authentication layer, pass the required proxy headers with repeatable `-H` / `--header` flags during login:

```bash
luker-cli auth login --url https://luker.example.com \
  -H "CF-Access-Client-Id: <client-id>" \
  -H "CF-Access-Client-Secret: <client-secret>"
```

Saved credentials and headers are persisted in `~/.config/luker/config.json` (`0600` permissions), sent on every CLI and MCP request including RFC 8628 discovery and token polling, and isolated to the saved origin so switching `--url` or following cross-origin redirects never leaks tokens or proxy credentials. Pass `--clear-headers` to `auth login` to remove or replace previously saved headers without logging out. For headless or MCP clients, set `LUKER_HEADERS` as a JSON object; it applies only to the current invocation and is never written to `config.json` (precedence: `--header` > `LUKER_HEADERS` > saved config). Luker's own `Authorization: Bearer <token>` and CSRF headers are never overwritten by custom headers, and `auth status` / `mcp print-config` only display header names without exposing secret values.

Token management commands:

```bash
luker-cli auth status
luker-cli auth token list
luker-cli auth token create --label "codex-workstation" --expires-in-days 90
luker-cli auth token revoke <tokenId>
luker-cli auth logout
```

## CLI Command Reference

In addition to letting an AI drive the CLI, you can run `luker-cli` directly for manual inspection and scripting. Every command accepts `--url`, `--token`, `-H` / `--header`, `--tab <tabId>`, `--session <sessionId>`, and `--json`.

### Environment & Skills

Inspect server connectivity, CLI and server versions, outdated local harness skills, connected browser tabs, enabled extensions, and admin status:

```bash
luker-cli env --json
```

When the local `luker-cli` SemVer package version is older than the connected Luker server or when an installed `luker-cli` `SKILL.md` file differs from the version bundled with the CLI, `luker-cli` prints an update notice to `stderr` on both successful and failed commands without affecting `stdout` or `--json` output. Set `LUKER_NO_UPDATE_NOTICE=1` to suppress these notices.

List, read, or search built-in workbench skills, user skills, and skills declared by enabled extensions:

```bash
luker-cli skill list
luker-cli skill read luker-vfs-and-schemas
luker-cli skill read orchestrator
luker-cli skill search "floor_state"
luker-cli skill export-harness
```

### Reading & Editing Data

Read and modify character cards, world books, presets, chats, and extension settings through `luker-cli` instead of editing `data/` files or databases on disk while Luker is running. Writes through `luker-cli` validate formats automatically, refresh open browser tabs live, and integrate with Undo.

| Command | Purpose |
|---------|---------|
| `luker-cli ls [path] [-r]` | List directory entries (default `/`) |
| `luker-cli stat <path>` | Show path metadata |
| `luker-cli read <path>` | Read numbered text lines (`--offset`, `--limit`) or raw bytes (`--raw`) |
| `luker-cli cat <path>` | Stream unmodified raw bytes directly to stdout for piping to `jq` or redirection |
| `luker-cli write <path> [content]` | Create or overwrite a UTF-8 file from argument, `--file`, or `stdin` (or `--delete`) |
| `luker-cli edit <path>` | Exact anchor string replacement (`--old`, `--new`, `--replace-all`, or `--edits-file`) |
| `luker-cli rm <path> [-r] [-f]` | Delete a file or directory |
| `luker-cli mv <src> <dest>` | Move or atomically rename a resource |
| `luker-cli mkdir <path> [-p]` | Create a directory |
| `luker-cli cp <src> <dest> [-r]` | Copy binary files or directory trees between local paths, `vfs:/...`, and `-` (`stdin`/`stdout`) |
| `luker-cli bash [command]` | Run sandboxed server-side `rg`, `grep`, `jq`, `sed`, `awk`, `find`, and `diff` pipelines |

Examples:

```bash
# Upload a local CardApp directory or character avatar image
luker-cli cp -r ./my-cardapp vfs:/character/by-avatar/hero.png/card-app
luker-cli cp ./portrait.png vfs:/character/by-avatar/hero.png/avatar.png

# Run cross-resource search on the server via stdin to avoid nested quoting
luker-cli bash <<'EOF'
rg -n "Silver Birch" /worldbooks/all/*/entries /character/by-avatar
EOF
```

### Change History & Undo

Every persistent VFS mutation (`edit`, `write`, `cp`, `rm`, `mv`, `mkdir`, or a `bash` pipeline that modifies persistent paths) automatically records an undoable turn and returns its `turnId`. Multiple writes inside a single `luker-cli bash` run or a recursive `luker-cli cp -r` upload are grouped into one atomic turn automatically, and every recorded turn appears live in **Workbench → Change history** with `CLI` or `MCP` filters:

```bash
# List recent recorded turns
luker-cli tx list

# Inspect the unified diff for a specific turnId
luker-cli tx diff <turnId>

# Revert the entire turn or pass --resource to revert specific items
luker-cli undo <turnId>
```

### Live Browser Actions & REST Endpoints

When a Luker browser tab is open, invoke live browser actions with `luker-cli page <action>` (run `luker-cli page --help` for the full list of actions and parameters):

```bash
# Dry-run prompt assembly without calling an upstream model
luker-cli page prompt_simulate

# Capture the live viewport to a local file
luker-cli page app_capture --out ./shot.jpg

# Call an extension's runtime API inside the active tab
luker-cli page app_evaluate --file ./inspect-graph.js
```

For server operations without a file path mapping—such as chat export, merge/split, tokenizers, Trash restore, backups, or generation abort—call `/api/*` directly with `luker-cli api`:

```bash
luker-cli api POST /api/stats/get
luker-cli api POST /api/chats/export -d '{"avatar_url":"Seraphina.png","file":"chat.jsonl","format":"jsonl"}' -o ./chat.jsonl
```

### Diagnostic Shortcuts

| Command | Description |
|---------|-------------|
| `luker-cli logs [frontend\|server] [-n N]` | Read frontend console logs or administrator-only server logs |
| `luker-cli inspect [list\|show\|messages\|tools\|reply] [requestId]` | Inspect captured model requests (`requestId` defaults to `latest`) |
| `luker-cli perf frontend [--profile <ms>]` | Read a live browser performance snapshot or run frontend profiling |
| `luker-cli perf backend` | Read administrator-only server process and memory diagnostics |
| `luker-cli perf heap [-o file.heapsnapshot]` | Capture and download an administrator-only server heap snapshot |

## MCP Tools & Resources

`luker-cli mcp` exposes the following tools:

| Tool | Capabilities |
|------|--------------|
| `luker_vfs_read` | Read numbered text lines, list directories, or stat paths |
| `luker_vfs_edit` | Apply single or batched exact anchor replacements with diff hunks or anchor diagnostics |
| `luker_vfs_write` | Write UTF-8 text or Base64 binary payloads, delete, move, or create directories |
| `luker_vfs_bash` | Run sandboxed server-side search and filtering pipelines |
| `luker_page_action` | Invoke live browser actions (`app_capture` returns an image content block directly) |
| `luker_api` | Call `/api/*` endpoints with the authenticated account's permissions |
| `luker_turn` | Inspect recorded turns (`list`, `summary`) and revert changes via 3-way undo (`revert`) |

Read-only MCP resources:

- `luker://env` — runtime environment, active browser tab status, enabled extensions, and admin flag
- `luker://skills/index` — index of user, workbench, and enabled extension skills
- `luker://skills/{path}` — read any skill document or reference file

## Account Permissions

`luker-cli` and `luker-cli mcp` operate under the authenticated Luker account with the same permissions as the web interface. Under multi-user deployments, regular accounts can access only their own character cards, world books, chats, presets, settings, and frontend logs; server logs, backend performance diagnostics, heap snapshots, and server configuration are restricted to administrators. Under single-user deployments, the sole local account has administrator access.

## Related Pages

- [AI Assistant](/advanced/workbench/ai-assistant) — built-in diagnostic and authoring agent inside Workbench
- [Workbench Overview & Setup](/advanced/workbench/) — Change history, Undo, and Workbench settings
- [Skills](/advanced/skills/) — authoring and managing reusable skills across scopes
- [Frontend Plugin Development](/development/frontend-plugin) — declaring plugin `skills` in `manifest.json` and subscribing to `VFS_MUTATED`
- [Server Plugin Development](/development/server-plugin) — accessing server-side `context.ai` services from backend plugins
- [Device Authorization & Personal Access Tokens](/development/device-auth) — protocol and API reference for external clients and integrations
:::
