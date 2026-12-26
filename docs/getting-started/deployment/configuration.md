# Configuration

::: tip What Configuration Controls
Sets server networking, authentication, IP/host whitelists, proxies, automatic backups, storage engines (`fs`, `sqlite`, `mysql`, `postgres`), and plugin directories in `config.yaml`.
:::

::: quick

## Step 1: Check Whether You Need to Edit `config.yaml` {#quick-scenarios}

Pick the scenario that matches your setup:

| Scenario | Edit `config.yaml`? | What to Do |
| --- | --- | --- |
| **Local personal use on one computer** | No | Keep the default settings as shipped—skip straight to launching Luker. |
| **Access from your phone or tablet on the same Wi-Fi** | Yes | Apply **Scenario A** below (`listen: true` + LAN `whitelist`). |
| **Self-hosting on a VPS or public domain** | Yes | Apply **Scenario B** below (`listen: true`, `whitelistMode: false`, login auth, `hostWhitelist`) plus an HTTPS reverse proxy. |
| **Routing API calls through a local proxy** | Yes | Apply **Scenario C** below (`requestProxy`). |
| **Large chat and character library (SQLite / MySQL / PostgreSQL)** | No manual YAML needed | Open **User Settings → Admin Panel → Storage Backend** to migrate users to `sqlite`, `mysql`, or `postgres` in one click. |

## Step 2: Locate and Open `config.yaml` {#quick-locate}

Luker creates `config.yaml` automatically on first launch. Open it in any plain-text editor (Notepad, VS Code, or TextEdit):

- **npm / Git installation**: `config.yaml` inside your Luker project folder
- **Desktop App (Windows)**: `%APPDATA%\Luker\config.yaml` (press `Win + R`, paste `%APPDATA%\Luker`, press Enter)
- **Desktop App (macOS)**: `~/Library/Application Support/Luker/config.yaml` (menu bar **Luker → Open data directory**)
- **Desktop App (Linux)**: `~/.config/Luker/config.yaml`
- **Docker**: the mounted `config.yaml` mapped to `/home/node/app/config/config.yaml`

## Step 3: Update Only the Target Keys in `config.yaml` {#quick-edit}

Locate the matching keys inside your existing `config.yaml` and update their values (append a key only if it is absent). Keep all other existing fields untouched—never replace the whole file with a partial snippet—and keep 2-space YAML indentation before saving.

### Scenario A: LAN Phone / Tablet Access {#quick-lan}

```yaml
port: 8000
listen: true
whitelistMode: true
whitelist:
  - ::1
  - 127.0.0.1
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
```

### Scenario B: Public Internet / VPS Deployment {#quick-vps}

Enable either multi-user accounts (`enableUserAccounts: true`, shown below) or single-user `basicAuthMode: true`, then place HTTPS termination in front of port `8000` (see [Remote Access](/getting-started/deployment/remote-access)):

```yaml
listen: true
whitelistMode: false
enableUserAccounts: true

rateLimiting:
  preferRealIpHeader: true

hostWhitelist:
  enabled: true
  hosts:
    - luker.example.com
```

Open a terminal in the Luker folder and set the administrator password for `default-user` before restarting:

```bash
node recover.js default-user replace-with-a-strong-password
```

### Scenario C: Route Outbound API Requests Through a Proxy {#quick-proxy}

```yaml
requestProxy:
  enabled: true
  url: http://127.0.0.1:7890
  bypass:
    - localhost
    - 127.0.0.1
```

## Step 4: Restart Luker and Verify {#quick-verify}

Restart Luker so the updated file takes effect:
- **Desktop App**: quit completely (**Luker → Quit** on macOS, or right-click the system tray icon → **Quit** on Windows) and relaunch.
- **Terminal (`npm` / Git)**: press `Ctrl + C`, then run `luker` (or `npm start`).
- **Docker**: run `docker compose restart` in your compose folder.

Confirm the startup console prints the expected listen address, authentication mode, and storage backend without warnings, and open your Luker URL in a browser to verify access.

:::

::: full

Luker's configuration file is `config.yaml` in the project root directory. On first launch, Luker copies a default configuration from `default/config.yaml` when the file is absent.

## Core Settings

### Data Directory

```yaml
dataRoot: ./data
```

The root directory for all user data (character cards, chat logs, presets, world info, etc.). In multi-user mode, each user's data is stored in a `<dataRoot>/<username>/` subdirectory.

### Port Settings

```yaml
port: 8000
```

The port the server listens on. To allow LAN access, also set `listen` to `true`:

```yaml
listen: true
listenAddress:
  ipv4: 0.0.0.0
  ipv6: "[::]"
protocol:
  ipv4: true
  ipv6: false
```

### SSL/TLS

```yaml
ssl:
  enabled: false
  certPath: "./certs/cert.pem"
  keyPath: "./certs/privkey.pem"
  keyPassphrase: ""
```

To enable HTTPS, set `enabled` to `true` and provide the certificate and private key paths. If the private key is password-protected, fill in `keyPassphrase`.

### Proxy Settings

SillyTavern supports forwarding outbound requests (such as API calls) through HTTP, HTTPS, or SOCKS proxies, and Luker inherits this feature:

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

- `url`: Proxy server address, supporting `http://`, `https://`, `socks://`, `socks4://`, `socks4a://`, `socks5://`, `socks5h://`, and `pac+*://` protocols
- `bypass`: List of addresses that bypass the proxy

### CORS Proxy

```yaml
enableCorsProxy: false
```

When enabled, Luker provides a CORS proxy endpoint for frontend cross-origin request forwarding.

## Authentication and Multi-User

### Basic Authentication

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

When enabled, accessing Luker requires a username and password. Suitable for single-user scenarios.

### Multi-User Mode

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`: Enables the multi-user account system, giving each user an independent data directory
- `enableDiscreetLogin`: Hides the account list on the login page; users enter their handle manually
- `perUserBasicAuth`: Enables independent HTTP Basic authentication for each user

The multi-user system also provides self-service registration, GitHub OAuth and Discord OAuth. Configure them in the admin panel under "Auth & Limits"; see [Authentication and Security](/getting-started/deployment/authentication).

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

### SSO (Single Sign-On)

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
```

Luker supports single sign-on through reverse proxy authentication solutions like Authelia or Authentik. For detailed configuration, see [Authentication and Security](/getting-started/deployment/authentication).

### Host Whitelist

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

Restricts which host addresses are allowed to access the server. When `scan` is enabled, it logs warnings about requests from untrusted hosts not in the whitelist, without blocking them (unless `enabled` is also set to `true`).

## Security Settings

### IP Whitelist

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

Whitelist mode is enabled by default, allowing only local access. To allow LAN access, add the corresponding IPs to the `whitelist` list, or disable `whitelistMode`.

::: warning Disabling the whitelist can cause the process to exit
If you set `whitelistMode: false`, Luker requires another protection layer. Otherwise it will detect an insecure setup at startup and terminate the process (in Docker, this manifests as the container restarting in a loop). To expose the server safely, do at least one of the following:

- Enable `basicAuthMode` and configure `basicAuthUser` — see [Authentication](/getting-started/deployment/authentication)
- Enable multi-user mode (`enableUserAccounts: true`) **and** set a password for every admin user via `node recover.js default-user <password>` — see [Authentication › Password Reset](/getting-started/deployment/authentication#password-reset). Both are required: enabling accounts alone still fails the check while admin users have no password, and setting a password alone still fails while accounts are disabled.
- Set `securityOverride: true` (debugging only — **never** use this on a public network)
:::

### Session and CSRF

```yaml
sessionTimeout: -1
disableCsrfProtection: false
securityOverride: false
```

- `sessionTimeout`: Session timeout in seconds; `-1` means no timeout
- `disableCsrfProtection`: Disables CSRF protection (not recommended)
- `securityOverride`: Security override switch (for debugging only)

### Sync Private Addresses {#sync-private-addresses}

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

By default, non-admin accounts on multi-user installations cannot make outbound LAN or S3 sync connections to private, loopback or link-local destinations. Administrators and single-user mode with user accounts disabled are exempt.

Setting `allowPrivateAddressesForUsers: true` permits those users to reach private destinations through sync. Enable it only for users who should have access to the server's private network. It does not enable LAN listening or replace firewall, whitelist or authentication settings.

See [Sync](/operations/sync/), [LAN setup](/operations/sync/lan-sync) and [S3 setup](/operations/sync/s3-sync).

## Backup and Storage

```yaml
backups:
  common:
    numberOfBackups: 50
  chat:
    enabled: true
    checkIntegrity: true
    maxTotalBackups: -1
    throttleInterval: 10000
  allowFullDataBackup: true
```

- `checkIntegrity`: Enables chat file integrity checks to prevent concurrent write conflicts
- `throttleInterval`: Backup throttle interval in milliseconds to avoid excessive backups
- `maxTotalBackups`: Maximum number of chat backups; `-1` means unlimited

## Storage Backend

```yaml
storage:
  mode: fs
  mysql:
    url: mysql://user:pass@host:3306/luker
    poolSize: 10
  postgres:
    url: postgresql://user:pass@host:5432/luker
    poolSize: 10
```

Luker can persist user data through one of several backends. The `mode` key chooses which one; the matching sub-block is only consulted when its mode is selected.

- `fs` (default): one file per chat / preset / world / etc. under `<dataRoot>/<handle>/`. Recommended for single-user installs and the easiest backend to inspect by hand.
- `sqlite`: one self-contained `luker-storage.sqlite` file per user under `<dataRoot>/<handle>/`. Suits installs that want a single transactional file without operating a separate database service.
- `mysql`: one shared MySQL 8.0+ database. Suitable for multi-user deployments that already run MySQL.
- `postgres`: one shared PostgreSQL 14+ database; same shape as MySQL but using PostgreSQL.

Switching backends requires running the migration tool first. In the admin panel's Storage Backend tab, pick the target backend; Luker migrates every user, then switches the storage engine and writes `mode` to `config.yaml`. Data is read-only during the migration. If one user fails, that user's snapshot stays under `<dataRoot>/_storage-migrations/` and re-running resumes the migration.

The command-line script accepts any source and target pair; pass the connection string for the engines involved, for example `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>`.

The desktop app supports only the `fs`, `mysql`, and `postgres` backends.

In Termux, run `npm run storage:install-sqlite` before enabling the `sqlite` backend.

## Other Settings

```yaml
logging:
  enableAccessLog: true
  minLogLevel: 0

rateLimiting:
  preferRealIpHeader: false

thumbnails:
  enabled: true
  format: jpg
  quality: 95

requestInspector:
  ttlMs: 7200000
  cleanupIntervalMs: 300000
  byteBudgetBytes: 268435456

disableUpdateCheck: false
generationAckGraceMs: 15000
```

- `logging`: Log configuration; `minLogLevel` controls the minimum log level
- `rateLimiting`: Rate limiting; `preferRealIpHeader` uses the real IP behind a reverse proxy
- `thumbnails`: Thumbnail generation configuration
- `requestInspector`: In-memory request record retention; see [Request Inspector](/operations/diagnostics/request-inspector#record-retention)
- `disableUpdateCheck`: Skips the startup and client update check for installs whose version is managed elsewhere, such as Nix or a system package manager
- `generationAckGraceMs`: Grace period in milliseconds before a completed generation is persisted when the client has not acknowledged it yet; minimum 1000

## Plugin and Extension Paths

```yaml
serverPluginsPath: ./plugins
globalExtensionsPath: ./public/scripts/extensions/third-party
```

- `serverPluginsPath`: Server-side plugin directory
- `globalExtensionsPath`: Global frontend extension directory (where third-party extensions are installed)

:::
