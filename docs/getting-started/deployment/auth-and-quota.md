# Auth and Quotas

::: tip What Auth and Quotas Provide
Enables self-registration, GitHub and Discord OAuth login with optional server/role checks, per-user disk storage quotas, and centralized server logs for multi-user Luker instances.
:::

## Step 1: Enable Multi-User Mode and Sign In as Admin

1. Open **User Settings → Admin Panel → Server → Config → Security & Access → Accounts & Sessions** (see [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center)), turn on **Enable multi-user accounts**, and click **Save**—or set `enableUserAccounts: true` in `config.yaml`:

```yaml
enableUserAccounts: true
```

2. If `default-user` has no password yet, set one from the Luker folder and restart Luker:

```bash
node recover.js default-user replace-with-a-strong-password
```

3. Sign in to Luker as `default-user` (or another administrator account) and open **User Settings → Admin Panel → Server → Auth & Limits**.

## Step 2: Configure Authentication

### Self-Registration

Toggle **Account Registration** on under **Auth & Limits** to show a **Create account** form on the login page. Self-registered accounts start as non-admin users immediately and inherit the default storage quota. When turned off, the registration endpoint rejects all requests.

### GitHub OAuth Login

1. Open [GitHub Developer Settings → OAuth Apps](https://github.com/settings/developers) and click **New OAuth App**.
2. Set **Authorization callback URL** to `https://your-domain/api/users/oauth/callback/github` (Luker derives the callback URL from the active host).
3. Copy **Client ID** and **Client Secret** into the GitHub OAuth fields under **Admin Panel → Server → Auth & Limits**, toggle it on, and save.
4. Optionally control automatic account creation: when turned off, only existing local accounts can sign in through GitHub.

### Discord OAuth Login

1. Open [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → **OAuth2**.
2. Add Redirect URL `https://your-domain/api/users/oauth/callback/discord`.
3. Copy **Client ID** and **Client Secret** into the Discord OAuth fields under **Admin Panel → Server → Auth & Limits**, optionally enter allowed Discord Server IDs and Role IDs for membership gating, and save.

Username and password login remains available alongside OAuth. OAuth credentials are stored on the server; restrict filesystem access to the Luker data directory.

## Step 3: Set Per-User Storage Quotas

1. Under **Auth & Limits**, enter a default per-user storage limit (for example `500 MB` or `2 GB`) and save so every newly created account inherits it.
2. To assign a custom limit to an individual account, edit that user under **Admin Panel → Users** (see [User Management](/getting-started/deployment/admin-panel#user-management))—the updated limit applies immediately.

- Quotas track files uploaded and saved by that account.
- When an account reaches its limit, new writes are rejected while existing files stay intact.
- Token accounting is tracked separately in [Request Inspector](/operations/diagnostics/request-inspector) and is independent of disk quotas.

## Step 4: Verify and Inspect Server Logs

1. Open Luker in a private or incognito browser window and confirm the enabled **Create account**, **GitHub**, or **Discord** buttons appear on the login page.
2. Sign in to a user account and open [Storage Inspector](/operations/sync/storage-inspector) to confirm the quota bar matches the configured limit.
3. Administrators can inspect and export startup, request, and error logs in [Logging](/operations/diagnostics/logging). Review exported logs before sharing since request trails may contain sensitive headers or keys.

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel) — Visual Server Config Center, Raw YAML editor, and user management
- [Authentication and Security](/getting-started/deployment/authentication) — Basic Auth, multi-user accounts, password reset, and SSO
- [Configuration](/getting-started/deployment/configuration) — Listen address, HTTPS, and accounts
- [Logging](/operations/diagnostics/logging) — Viewing and exporting server and browser logs
- [Request Inspector](/operations/diagnostics/request-inspector) — Token usage records
