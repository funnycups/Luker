# Authentication and Security

::: tip What Authentication and Security Controls Do
Protect your Luker instance with Basic Auth, multi-user accounts, self-service registration, GitHub or Discord OAuth, reverse-proxy SSO, IP/host whitelists, and per-user storage quotas.
:::

::: quick

## Option A: Protect a Single-User Instance with Basic Auth {#quick-single}

1. Open **User Settings → Admin Panel → Server → Config → Security & Access → HTTP Basic Auth** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), enable **Enable HTTP Basic Auth**, enter **Basic Auth username** and **Basic Auth password**, and click **Save**.
2. Headless or disk alternative: edit `config.yaml` in your Luker root or data directory (`%APPDATA%\Luker\config.yaml` on Windows, `~/Library/Application Support/Luker/config.yaml` on macOS) and save:

```yaml
basicAuthMode: true
basicAuthUser:
  username: admin
  password: replace-with-a-strong-password
```

3. Restart Luker (press `Ctrl + C` and rerun `luker` / `npm start`, run `docker compose restart`, or quit and relaunch the Desktop App).

## Option B: Enable Multi-User Accounts and Admin Login {#quick-multi}

1. Open **User Settings → Admin Panel → Server → Config → Security & Access → Accounts & Sessions**, turn on **Enable multi-user accounts**, and click **Save** (or set `enableUserAccounts: true` in `config.yaml` on disk):

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
```

2. Open a terminal in the Luker project root (on Windows press `Win + R`, type `powershell`, press Enter, then `cd` into your Luker folder) and set a password for the built-in `default-user` administrator:

```bash
node recover.js default-user replace-with-a-strong-password
```

Confirm the terminal prints that the password for `default-user` has been updated.
3. Restart Luker, open `http://localhost:8000`, and sign in as `default-user` with the password you set.
4. Open **User Settings → Admin Panel → Users** to create users (see [Admin Panel](/getting-started/deployment/admin-panel#user-management)), or follow [Auth and Quotas](/getting-started/deployment/auth-and-quota) for GitHub/Discord OAuth login, self-registration, and per-user disk quotas.

## Verify {#quick-verify}

1. Open your Luker URL in a private or incognito browser window.
2. Confirm a browser login prompt (Option A) or the Luker sign-in screen (Option B) blocks access until valid credentials are entered.

:::

::: full

Luker provides multi-layered access control and security mechanisms, from simple password protection to OAuth social login and storage quota management, covering deployment scenarios ranging from personal use to team sharing.

## Basic Auth Mode

The simplest form of access protection. Enable it visually in **User Settings → Admin Panel → Server → Config → Security & Access → HTTP Basic Auth** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), or set it in `config.yaml`:

```yaml
basicAuthMode: true
basicAuthUser:
  username: user
  password: password
```

Suitable for single-user scenarios, such as when you've deployed Luker on a server and want to prevent others from accessing it.

::: tip
Basic Auth is HTTP-level authentication — the browser will display a native login dialog. If you need a friendlier login interface with multi-user support, use the multi-user account system instead.
:::

## Multi-User Account System

Enable multi-user mode in **User Settings → Admin Panel → Server → Config → Security & Access → Accounts & Sessions → Enable multi-user accounts**, or set it in `config.yaml` so each user gets an independent data directory and login credentials:

```yaml
enableUserAccounts: true
```

### Creating and Managing Users

Once multi-user mode is enabled, administrators can create, edit, and delete user accounts under **User Settings → Admin Panel → Users** (see [User Management](/getting-started/deployment/admin-panel#user-management)). Each user's data (character cards, chat logs, presets, etc.) is stored in a separate subdirectory, isolated from other users.

### Default User

The system includes a built-in default user named `default-user`. If you switch from single-user mode to multi-user mode, your existing data will belong to this default user.

### Password Reset

If you forget a user's password, you can reset it via the command-line tool:

```bash
# Reset user password
node recover.js <username> <new-password>

# Example: reset default-user's password
node recover.js default-user myNewPassword

# Omit password to clear it
node recover.js default-user
```

::: tip
This command must be run from the Luker project root directory. The server does not need to be running.
:::

### Web-Based Password Recovery

In addition to the command-line tool, Luker supports initiating password recovery from the web interface. When a user clicks "Forgot Password" on the login page, the system generates a recovery code and **prints it to the server console**. The administrator provides the recovery code to the user, who can then complete the password reset on the web page.

::: warning
The recovery code is only output to the server console. Make sure only trusted administrators have access to the console logs.
:::

### Discreet Login Mode

Toggle **Discreet login** under **Admin Panel → Server → Config → Security & Access → Accounts & Sessions** (applies immediately), or set it in `config.yaml`:

```yaml
enableDiscreetLogin: true
```

When enabled, the login page stops listing existing accounts. Users type their handle and password instead of picking an account, so account names are not exposed to visitors.

## Self-Service Registration

The login page can optionally show a "Create account" form so visitors can register themselves without administrator intervention. This is **disabled by default** — toggle it under **User Settings → Admin Panel → Server → Auth & Limits → Account Registration**.

New accounts created via self-registration:

- Default to non-admin role
- Are enabled immediately (no email verification or approval step)
- Inherit the default storage quota set in the same admin panel

The login page exposes a "Don't have an account? Create one" link only when this is enabled. Direct POSTs to the registration endpoint are also rejected while disabled.

::: warning
Self-service registration is intended for trusted networks or invite-gated deployments. If you expose Luker to the public internet, prefer OAuth or admin-created accounts so you can vet new users.
:::

## GitHub OAuth Login

Luker supports logging in with a GitHub account. Users are redirected to GitHub's authorization page, and upon completion, a local user account is automatically created or linked.

Configuration: Set up GitHub OAuth App credentials (`clientId` and `clientSecret`) under **User Settings → Admin Panel → Server → Auth & Limits**. OAuth settings are persisted in server storage under `data/_storage`, separate from `config.yaml`.

You'll need to create an OAuth App on GitHub first, setting the callback URL to `https://your-domain/api/users/oauth/callback/github`.

Accounts created through OAuth have no local password, and the password login path is closed for them — they always sign in through their provider. If a user (or an admin via the change-password flow) later sets a local password, both credentials work: password login is accepted and OAuth login keeps functioning.

## Discord OAuth Login

Luker also supports Discord OAuth login with finer-grained access control — it can verify whether a user is a member of a specific Discord server and whether they hold specific roles.

Discord OAuth credentials (`clientId`, `clientSecret`) are also configured under **User Settings → Admin Panel → Server → Auth & Limits**, alongside allowed server IDs and required role IDs to restrict access. The callback URL is `https://your-domain/api/users/oauth/callback/discord`.

This is particularly useful for community-shared Luker instances — only specific members of your Discord server can log in and use it.

::: tip
If you don't need OAuth login, there's no need to enable it in the Admin Panel. Luker still supports Basic Auth and multi-user account authentication as described above.
:::

## SSO

With multi-user accounts enabled, Luker can auto-login a user whose identity a reverse proxy has already verified. Configure `sso` in **User Settings → Admin Panel → Server → Config → Raw YAML** (see [Raw YAML Editor](/getting-started/deployment/admin-panel#raw-yaml)) or in `config.yaml` on disk:

```yaml
sso:
  autheliaAuth: true
  authentikAuth: false
  trustedProxies:
    - 127.0.0.1
    - ::1
```

- Authelia asserts the user through the `Remote-User` header.
- Authentik asserts the user through the `X-Authentik-Username` header.

The header value must match the handle of an existing enabled account; Luker does not create accounts from SSO. `sso.trustedProxies` lists the proxy addresses allowed to assert a user. Requests from any other address ignore the header. Setting it to `['*']` trusts every client, so reserve that for deployments where the proxy is the only way in.

## Storage Quota Management

In multi-user deployments, administrators can set storage quotas for each user to prevent individual users from consuming excessive disk space:

- **Quota limit** — The maximum storage space a user can use

When a user's storage usage exceeds the quota, file upload and save operations will be rejected until the user cleans up data or the administrator adjusts the quota.

Administrators can set quotas individually for each user under **User Settings → Admin Panel → Users** and configure the default quota under **Admin Panel → Server → Auth & Limits**.

## Whitelist

Luker enables IP whitelist mode by default, and `listen` defaults to `false` (only listening on the loopback address), so LAN devices cannot connect directly. Configure both visually in **User Settings → Admin Panel → Server → Config** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)) or in `config.yaml`:

1. **Enable listening** — Turn on **Network & Proxy → Server Listening → Listen on external interfaces** (or set `listen: true` in `config.yaml`):

```yaml
listen: true
```

2. **Configure the whitelist** — Add LAN ranges under **Security & Access → IP Whitelist → Allowed IP patterns**, or turn off **Enable IP whitelist** alongside authentication:

```yaml
whitelistMode: true
whitelist:
- ::1
- 127.0.0.1
- 192.168.1.0/24  # your LAN subnet
```

Luker also supports a host header whitelist (`hostWhitelist`) under **Config → Security & Access → Host Whitelist** to restrict allowed hostnames and log suspicious `Host` headers.

## Security Best Practices

If you need to expose Luker to the public internet, make sure to implement the following security measures:

1. **Use a Reverse Proxy + HTTPS** — Use a reverse proxy like Nginx or Caddy to provide HTTPS encryption, preventing data from being intercepted in transit
2. **Enable Authentication** — Turn on Basic Auth or the multi-user account system to prevent unauthorized access
3. **Configure Whitelists** — If only specific IPs need access, keep whitelist mode enabled
4. **Protect Configuration and Storage Files** — `config.yaml` can contain sensitive credentials (Basic Auth passwords, proxy URLs, database connection strings, TLS key passphrases) and `data/_storage` holds OAuth secrets; never commit them to public repositories
5. **Keep Updated** — Update Luker regularly to get the latest security fixes

::: warning
Never expose Luker to the public internet without any authentication mechanism. Even for internal network deployments, it's recommended to enable at least Basic Auth protection.
:::

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel) — Visual Server Config Center, Raw YAML editor, and user management
- [Configuration](/getting-started/deployment/configuration) — Complete configuration reference
- [Auth and Quotas](/getting-started/deployment/auth-and-quota) — Step-by-step setup for GitHub/Discord OAuth, self-registration, and per-user storage quotas

:::
