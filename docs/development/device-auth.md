# Device Authorization & Personal Access Tokens

Luker implements **RFC 8628** OAuth 2.0 Device Authorization Grant alongside **RFC 8414** authorization server metadata discovery so desktop apps, CLIs, browser extensions, and external scripts can authenticate against any self-hosted Luker instance without pre-registration.

External applications supply their own `client_id` and `client_name`. Once the user clicks **Approve** in the browser, Luker issues a `lkr_` Personal Access Token under the logged-in account; subsequent HTTP requests attach `Authorization: Bearer <token>` and run with that account's exact permissions.

## RFC 8414 Metadata Discovery

Query `GET /.well-known/oauth-authorization-server` to discover the device authorization endpoints dynamically. Standard OAuth 2.0 Device Flow libraries can initialize directly from this document:

```http
GET /.well-known/oauth-authorization-server HTTP/1.1
Host: luker.example.com
```

```json
{
  "issuer": "https://luker.example.com",
  "device_authorization_endpoint": "https://luker.example.com/api/users/device-auth/authorize",
  "token_endpoint": "https://luker.example.com/api/users/device-auth/token",
  "grant_types_supported": [
    "urn:ietf:params:oauth:grant-type:device_code"
  ],
  "response_types_supported": [],
  "token_endpoint_auth_methods_supported": ["none"],
  "scopes_supported": ["full"]
}
```

## Step 1: Request Device & User Codes

Send a `POST` request to `/api/users/device-auth/authorize`. Both `application/x-www-form-urlencoded` and `application/json` bodies are supported, with no session cookie or CSRF token required:

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `client_id` | No | `luker-cli` | Application identifier (must match the value sent when polling `/token`) |
| `client_name` | No | Same as `client_id` | Application display name shown on the browser confirmation screen |
| `scope` | No | `full` | Standard OAuth scope field |
| `label` | No | Same as `client_name` | Suggested token label (editable by the user on the approval page) |
| `expires_in_days` | No | `null` | Optional positive integer lifetime in days (editable by the user) |

Response (`200 OK`, `Cache-Control: no-store`, `Pragma: no-cache`):

```json
{
  "device_code": "a4f9...64-hex-characters...",
  "user_code": "BCDF-GHJK",
  "verification_uri": "https://luker.example.com/device-auth",
  "verification_uri_complete": "https://luker.example.com/device-auth?user_code=BCDF-GHJK",
  "expires_in": 600,
  "interval": 2
}
```

- `user_code` uses the unambiguous consonant alphabet `BCDFGHJKLMNPQRSTVWXZ` formatted as `XXXX-XXXX`; case, spaces, and hyphens are normalized on lookup.
- Keep `device_code` private to the client process and out of user-visible output or transcripts.
- Requests are rate-limited by IP; exceeding the limit returns `429`, `{"error": "slow_down"}`, and a `Retry-After` header.

## Step 2: Direct the User to Browser Approval

Open `verification_uri_complete` in the user's browser, or display `verification_uri` and `user_code` for manual entry when launching a browser is unavailable.

![Browser Device Authorization approval page displaying the verification code, client identity, account role, token label, expiration input, and Deny and Approve buttons](/images/cli-and-mcp/01-device-auth-approve.png)

- If the browser is not signed into Luker, `/device-auth` redirects to `/login` and returns to the confirmation screen immediately after sign-in.
- The user verifies `user_code`, application name, and requester IP, optionally adjusts the token label or expiration window, and clicks **Approve** or **Deny**. Approval routes require an authenticated browser session and CSRF token.

## Step 3: Poll for the Access Token

Wait at least `interval` seconds between requests, then `POST` to `/api/users/device-auth/token` using `application/x-www-form-urlencoded` or `application/json`:

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### Polling Error Responses

Per RFC 8628 Section 3.5, polling errors return HTTP `400`, `429`, or `503`:

| `error` | Meaning | Client Action |
|---------|---------|---------------|
| `authorization_pending` | User has not responded yet | Wait `interval` seconds and poll again |
| `slow_down` | Polled faster than the minimum interval | Increase interval to the returned `interval` (or add 2 seconds) |
| `access_denied` | User clicked **Deny** | Stop polling and report cancellation |
| `expired_token` | Code expired, unknown, or already claimed | Stop polling and start a new authorization if needed |
| `invalid_grant` | `client_id` does not match the initiating request | Stop polling and fix client parameters |
| `unsupported_grant_type` | `grant_type` is not `urn:ietf:params:oauth:grant-type:device_code` | Fix request body |
| `invalid_request` | Missing required `device_code` or `client_id` | Fix request body |
| `temporarily_unavailable` | Server pending authorization queue is full (`503`) | Wait briefly and retry initiating authorization |

### Approval Response

Once approved, the next poll returns `200 OK` with `Cache-Control: no-store`:

```json
{
  "access_token": "lkr_0123456789abcdef.<64-hex-secret>",
  "token_type": "Bearer",
  "scope": "full",
  "expires_in": 7776000,
  "token_id": "0123456789abcdef",
  "handle": "alice",
  "is_admin": false
}
```

- `expires_in` is present only when the token has an expiration date.
- The server erases the plaintext `access_token` from memory immediately upon delivery; polling the same `device_code` again returns `expired_token`.
- Store `access_token` in the OS keychain or a user-private configuration file (`0600`).

## Calling Luker APIs with the Issued Token

Attach the token on every HTTP request:

```http
Authorization: Bearer lkr_0123456789abcdef.<64-hex-secret>
```

- Requests carrying a valid `lkr_` Bearer token bypass CSRF and HTTP Basic Auth checks; malformed, revoked, expired, or disabled-account tokens always return `401 Unauthorized`.
- Tokens stay valid across browser password changes and session sign-outs until revoked under **User Settings → Account → API Tokens** or via `DELETE /api/users/tokens/:id`, until expiration, or until the account resets data, is disabled, or is deleted.
- Tokens inherit the approving account's permissions. Under multi-user mode, admin endpoints, server configuration, server logs, and backend performance diagnostics require an administrator account.

### Account & Token Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/users/me` | Return the authenticated account's `handle`, `name`, and `admin` flag |
| `GET` | `/api/users/tokens` | List Personal Access Token metadata for the current account |
| `POST` | `/api/users/tokens` | Create a new token; JSON body accepts `label` and `expiresInDays` |
| `DELETE` | `/api/users/tokens/:id` | Revoke a token by ID |

### Virtual Filesystem & Transaction Endpoints (`/api/ai/*`)

For reading and modifying character cards, world books, chats, presets, settings, skills, and extension state, use the unified `/api/ai/*` virtual filesystem endpoints. Writes work consistently across filesystem, SQLite, MySQL, and PostgreSQL storage engines, live-refresh open browser tabs, and integrate with Undo transactions:

| Method | Path | Request Shape & Behavior |
|--------|------|--------------------------|
| `POST` | `/api/ai/vfs/list` | List directory entries; body `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/stat` | Stat path kind, size, and mtime; body `{ path }` |
| `POST` | `/api/ai/vfs/read` | Read UTF-8 text lines; body `{ path, offset?, limit? }` |
| `POST` | `/api/ai/vfs/write` | Write or delete a file; body `{ path, content, delete?, recursive?, force? }` |
| `POST` | `/api/ai/vfs/edit` | Exact anchor replacement; body `{ path, old_string, new_string, replace_all? }` or `{ path, edits }` |
| `POST` | `/api/ai/vfs/mv` | Move or atomically rename a resource; body `{ src, dest }` |
| `POST` | `/api/ai/vfs/mkdir` | Create a directory; body `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/rm` | Remove a file or directory; body `{ path, recursive?, force? }` |
| `GET` | `/api/ai/vfs/raw?path=...` | Download raw binary bytes (such as avatar PNGs or fonts) |
| `PUT` | `/api/ai/vfs/raw?path=...` | Upload a raw binary request body |
| `POST` | `/api/ai/vfs/bash` | Execute a sandboxed search pipeline on the server; body `{ command, cwd? }` |
| `POST` | `/api/ai/turns/begin` | Start a transaction (`{ turnId?, source? }`) to group multiple writes; standalone persistent VFS writes without `turnId` automatically create and finalize a single-step undoable transaction |
| `GET` | `/api/ai/turns` | List recorded transactions |
| `GET` | `/api/ai/turns/:turnId` | Fetch unified diff summary for a transaction |
| `POST` | `/api/ai/turns/finalize` | Finalize an active transaction (`{ turnId }`) |
| `POST` | `/api/ai/turns/revert` | Three-way revert an entire transaction or selected resources (`{ turnId, resourceIds? }`) |
| `POST` | `/api/ai/page/action` | Invoke a live browser Page Bridge action (`{ action, params?, tabId? }`) |

Common virtual paths:

- `/env.json` — runtime environment, active browser tab pointers, enabled extensions, and admin flag
- `/character/catalog.json` and `/character/by-avatar/<avatar>/card.json` — character catalog and full character card JSON
- `/character/by-avatar/<avatar>/avatar.png` and `/character/by-avatar/<avatar>/card-app/` — character portrait and CardApp files
- `/worldbooks/all/<name>/entries/` — per-entry world book files
- `/chats/by-character/<avatar>/<chat>/` — chat floors, chat state, and Memory Graph data
- `/preset/<apiId>/<name>.json` — global completion and reasoning presets
- `/settings/` — user settings, global variables, regex scripts, and extension settings
- `/skills/index.json` and `/skills/` — skill catalog, built-in schema guides, and extension skills

### Traditional REST Endpoints

Bearer tokens also authenticate Luker's domain REST routes across `/api/characters/*`, `/api/chats/*`, `/api/groups/*`, `/api/worldinfo/*`, `/api/presets/*`, `/api/settings/*`, `/api/state/*`, `/api/skills/*`, `/api/search/*`, `/api/backups/*`, `/api/stats/get`, and `/api/tokenizers/*`. See [Low-Level Endpoints](/development/extension-api/low-level-endpoints) for common route paths and RFC 6902 JSON Patch semantics.

## Minimal Reference Flow

This Node.js script discovers endpoints, requests browser approval, polls for the token, and immediately calls `/api/users/me` and `/api/ai/vfs/read`:

```js
const baseUrl = 'https://luker.example.com';

// 1. Discover endpoints (RFC 8414)
const meta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then(r => r.json());

// 2. Start authorization (RFC 8628)
const start = await fetch(meta.device_authorization_endpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: 'my-tool',
    client_name: 'My Luker Tool',
    scope: 'full',
  }),
}).then(r => r.json());

console.log(`Open ${start.verification_uri_complete} and confirm code ${start.user_code}`);

// 3. Poll until approved, denied, or expired
let accessToken = '';
let intervalMs = (start.interval || 2) * 1000;
while (!accessToken) {
  await new Promise(r => setTimeout(r, intervalMs));
  const res = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: start.device_code,
      client_id: 'my-tool',
    }),
  });
  const body = await res.json();
  if (res.ok && body.access_token) {
    accessToken = body.access_token;
    break;
  }
  if (body.error === 'authorization_pending') continue;
  if (body.error === 'slow_down') {
    intervalMs = body.interval ? body.interval * 1000 : intervalMs + 2000;
    continue;
  }
  throw new Error(`Device auth ended with ${body.error}: ${body.error_description}`);
}

// 4. Call account and virtual filesystem endpoints with the Bearer token
const authHeaders = { Authorization: `Bearer ${accessToken}` };

const me = await fetch(`${baseUrl}/api/users/me`, { headers: authHeaders }).then(r => r.json());
console.log('Account:', me.handle, 'Admin:', me.admin);

const catalog = await fetch(`${baseUrl}/api/ai/vfs/read`, {
  method: 'POST',
  headers: { ...authHeaders, 'Content-Type': 'application/json' },
  body: JSON.stringify({ path: '/character/catalog.json' }),
}).then(r => r.json());
console.log(catalog.content);
```

## Related Pages

- [CLI & MCP Server](/advanced/workbench/cli-and-mcp) — official reference client built on `@funnycups/luker-cli`
- [Low-Level Endpoints](/development/extension-api/low-level-endpoints) — traditional REST routes and JSON Patch format
- [Server Plugin Development](/development/server-plugin) — server-side domain services and `context.ai`
- [Frontend Plugin Development](/development/frontend-plugin) — declaring extension skills and subscribing to `VFS_MUTATED`
