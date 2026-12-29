# Device Authorization & Personal Access Tokens

Luker implements the **OAuth 2.0 Device Authorization Grant (RFC 8628)** with **RFC 8414** authorization server metadata discovery so external desktop apps, CLIs, browser extensions, and scripts can authenticate against any self-hosted Luker instance without pre-registering a client secret or asking users to copy passwords.

Approving a device authorization request in the browser mints a standard per-user **Personal Access Token** (`lkr_...`) that authenticates HTTP requests with `Authorization: Bearer <token>` and stays decoupled from browser login sessions.

## Trust Model & `client_id` Semantics

Self-hosted Luker instances have no central client registry, so `client_id` operates as an **untrusted public-client identifier**:

- Any external application can supply its own `client_id` and `client_name` without prior registration.
- `client_id` never bypasses browser confirmation and never grants elevated privileges.
- The server binds `client_id` between `/authorize` and `/token` per RFC 8628 Section 3.4, sanitizes control characters, and displays the client name, verification code, and requester IP on `/device-auth`.
- The issued token inherits the exact permissions of the approving Luker account. Under multi-user mode (`enableUserAccounts: true`), backend server diagnostics and server configuration endpoints remain restricted to administrators.

## RFC 8414 Server Metadata Discovery

Query `GET /.well-known/oauth-authorization-server` (public, `Cache-Control: no-store`) to discover the endpoints dynamically:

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

Standard OAuth 2.0 Device Flow libraries in Go, Python, Rust, Node.js, or Swift can initialize directly from this discovery document.

## Step 1: Request Device & User Codes

Send a `POST` request to `device_authorization_endpoint` (`/api/users/device-auth/authorize`). Both `application/x-www-form-urlencoded` (RFC 8628 standard) and `application/json` bodies are accepted. No session cookie or CSRF token is required.

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `client_id` | No | `luker-cli` | Public identifier for your application |
| `client_name` | No | Same as `client_id` | Human-readable application name shown on the approval screen |
| `scope` | No | `full` | Standard OAuth scope parameter |
| `label` | No | Same as `client_name` | Suggested label for the minted Personal Access Token (editable by the user on the approval page) |
| `expires_in_days` | No | `null` | Optional positive number of days before the issued token expires (editable by the user) |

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

- `user_code` uses the RFC 8628 Section 6.1 unambiguous consonant alphabet (`BCDFGHJKLMNPQRSTVWXZ`) formatted as `XXXX-XXXX`. Case, spaces, and hyphens are normalized on lookup.
- Keep `device_code` private to the client process; never display or log it to end users or third-party transcripts.
- Requests are IP rate-limited; exceeding the limit returns `429` with `{"error": "slow_down"}` and a `Retry-After` header.

## Step 2: Direct the User to Browser Approval

Open `verification_uri_complete` in the user's browser (or show `verification_uri` alongside `user_code` when launching a browser is not possible).

![Browser Device Authorization approval page displaying the verification code, client identity, account role, token label, and Approve or Deny controls](/images/cli-and-mcp/01-device-auth-approve.png)

- If the user is not logged into Luker, `/device-auth` redirects to `/login` with a validated same-origin return path and returns to `/device-auth` immediately after sign-in.
- On the confirmation screen, the user checks that `user_code` matches, optionally adjusts the token label or expiration window, and clicks **Approve** or **Deny**. Approval routes require an authenticated browser session and valid CSRF token.

## Step 3: Poll for the Access Token

Wait at least `interval` seconds between requests, then `POST` to `token_endpoint` (`/api/users/device-auth/token`) using `application/x-www-form-urlencoded` or `application/json`:

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### Polling Error Responses (`400 Bad Request` / `429 Too Many Requests`)

| `error` | Meaning | Client Action |
|---------|---------|---------------|
| `authorization_pending` | User has not approved or denied yet | Continue polling after `interval` seconds |
| `slow_down` | Polled faster than the current minimum interval | Increase polling delay to the returned `interval` (or add 2 seconds) |
| `access_denied` | User clicked **Deny** | Stop polling and report cancellation |
| `expired_token` | Code expired, never existed, or was already claimed | Stop polling and start a new authorization if needed |
| `invalid_grant` | `client_id` does not match the initiating request | Stop polling and fix client configuration |
| `unsupported_grant_type` | `grant_type` is not `urn:ietf:params:oauth:grant-type:device_code` | Fix request body |
| `invalid_request` | Missing required `device_code` or `client_id` | Fix request body |
| `temporarily_unavailable` | Server pending device authorization queue is temporarily full (`503`) | Wait briefly and retry starting authorization |

### Success Response (`200 OK`, `Cache-Control: no-store`)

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

- `expires_in` is included only when the issued token has an expiration date.
- **One-time claim**: the server wipes the plaintext `access_token` from memory immediately after returning this response. Polling the same `device_code` again returns `expired_token`.
- Store `access_token` securely (for example OS keychain or a `0600` file).

## Calling Luker APIs with the Issued Token

Attach the token on every HTTP request:

```http
Authorization: Bearer lkr_0123456789abcdef.<64-hex-secret>
```

- **No CSRF handshake required**: authenticated Bearer PAT requests bypass CSRF checks on the server while remaining authenticated by SHA-256 constant-time verification against stored token records.
- **HTTP Basic Auth compatibility**: RFC 8414 discovery (`GET /.well-known/oauth-authorization-server`), RFC 8628 handshake (`POST /api/users/device-auth/authorize` and `/token`), and requests carrying a valid `lkr_` Bearer token bypass HTTP Basic Auth challenges while browser approval (`/device-auth` and `/api/users/device-auth/{pending,approve,deny}`) remains protected by Basic Auth, login session, and CSRF. Malformed, revoked, expired, or disabled-account `lkr_` tokens always return `401 Unauthorized` without falling back to anonymous or default-user access.
- **Independent lifecycle**: browser password resets and "log out all sessions" do not invalidate PATs. A token stops working only when explicitly revoked under **Account → API Tokens** (or `DELETE /api/users/tokens/:id`), when it expires, when the account executes Reset Everything, or when the owning account is disabled or deleted.
- **Surface coverage**: the token works across both traditional Luker REST routes (`/api/*`) and the server-authoritative virtual filesystem endpoints (`/api/ai/vfs/*`, `/api/ai/bash`, `/api/ai/turns/*`).

## Minimal Reference Flow (Node.js)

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
let intervalMs = (start.interval || 2) * 1000;
while (true) {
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
    console.log('Authorized as', body.handle, 'token_id:', body.token_id);
    break;
  }
  if (body.error === 'authorization_pending') continue;
  if (body.error === 'slow_down') {
    intervalMs = (body.interval ? body.interval * 1000 : intervalMs + 2000);
    continue;
  }
  throw new Error(`Device auth ended with ${body.error}: ${body.error_description}`);
}
```

## Related Pages

- [CLI & MCP Server](/advanced/workbench/cli-and-mcp) — reference client implementation using `@funnycups/luker-cli`
- [Server Plugin Development](/development/server-plugin) — server-side domain services and `context.ai`
- [Frontend Plugin Development](/development/frontend-plugin) — declaring extension skills and subscribing to `VFS_MUTATED`
