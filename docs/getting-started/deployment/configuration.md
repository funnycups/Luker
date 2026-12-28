# Configuration

::: tip What Configuration Controls
Control network access, login protection, outbound proxies, automatic backups, storage engines, and server defaults through the [Admin Panel](/getting-started/deployment/admin-panel#visual-config-center), the built-in **Raw YAML** editor, or `config.yaml` on disk.
:::

::: quick

## Step 1: Check Whether Configuration Changes Are Needed {#quick-scenarios}

For single-device local use, no configuration changes are required—start Luker and use it directly.

To adjust network access, an outbound proxy, or login protection, open **User Settings → Admin Panel → Server → Config** (see [Admin Panel](/getting-started/deployment/admin-panel)).

![Visual Config center showing search bar, Raw YAML button, and six setting categories](/images/admin-panel/02-config-center-hub.png)

## Step 2: Configure Common Settings {#quick-edit}

### Allow Phones or Tablets on the Same LAN {#quick-lan}

1. In **Config**, open **Network & Proxy**, enable **Listen on external interfaces**, and click **Save**.
2. Return to **Config**, open **Security & Access**, paste `192.168.0.0/16` (or `10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16`) into **Allowed IP patterns**, click **Add**, and click **Save**.

For finding the host LAN IP and configuring Docker port mappings, see [LAN Access](/getting-started/deployment/lan-access).

### Route AI API Calls Through a Local Proxy {#quick-proxy}

1. In **Config**, open **Network & Proxy** and enable **Enable outbound proxy**.
2. Enter the local proxy address in **Proxy URL** (for example `http://127.0.0.1:7890` or `socks5://127.0.0.1:1080`), then click **Save**.

### Enable Login Password Protection {#quick-auth}

1. In **Config**, open **Security & Access** and enable **Enable HTTP Basic Auth**.
2. Set **Basic Auth username** and **Basic Auth password**, then click **Save**.

For multi-user accounts or public HTTPS access, see [Authentication and Security](/getting-started/deployment/authentication) and [Remote Access](/getting-started/deployment/remote-access).

## Step 3: Restart Luker and Verify {#quick-verify}

The network and authentication options above are marked **Restart required**. Restart Luker for them to take effect:

- **Desktop App**: quit completely (**Luker → Quit** on macOS, or right-click the system tray icon → **Quit** on Windows) and relaunch it.
- **Terminal (`npm` / Git)**: press `Ctrl + C`, then run `luker` or `npm start`.
- **Docker**: run `docker compose restart`.

Reopen Luker and confirm the pending-restart banner in **Config** is gone.

::: tip Manual Editing When the Browser UI Is Unreachable
Edit `config.yaml` directly on disk in a plain-text editor:
- **npm / Git**: `config.yaml` in the Luker directory (or data directory for the global `luker` CLI)
- **Windows Desktop**: `%APPDATA%\Luker\config.yaml`
- **macOS Desktop**: `~/Library/Application Support/Luker/config.yaml`
- **Linux Desktop**: `~/.config/Luker/config.yaml`
- **Docker**: the host file mounted to `/home/node/app/config/config.yaml`
:::

:::

::: full

Luker stores server configuration in `config.yaml` and copies defaults from `default/config.yaml` on first launch when absent.

## Editing Methods and File Locations

### Editing in the Admin Panel

When Luker is running, edit settings under **User Settings → Admin Panel → Server**:

- [Visual Config Center](/getting-started/deployment/admin-panel#visual-config-center) (**Config**) — structured forms, cross-category search, lossless YAML writes, startup safety validation, live reload, and pending-restart tracking.
- [Raw YAML Editor](/getting-started/deployment/admin-panel#raw-yaml) (**Config → Raw YAML**) — full-file YAML editor with syntax and safety validation for advanced keys.
- [Backup Settings](/getting-started/deployment/admin-panel#backup-settings) and [Storage Backend](/getting-started/deployment/admin-panel#storage-backend) — dedicated management pages for backup retention/pruning and database migration.

### `config.yaml` Locations on Disk

Use direct file editing for pre-launch provisioning, headless setups, or recovering from a misconfiguration:

| Install Method | Default `config.yaml` Path |
| --- | --- |
| **Git Clone** | `<luker-repo>/config.yaml` |
| **npm Global CLI (`luker`)** | macOS: `~/Library/Application Support/Luker/config.yaml`<br>Windows: `%LOCALAPPDATA%\Luker\Data\config.yaml`<br>Linux: `~/.local/share/Luker/config.yaml` |
| **Desktop App** | macOS: `~/Library/Application Support/Luker/config.yaml`<br>Windows: `%APPDATA%\Luker\config.yaml`<br>Linux: `~/.config/Luker/config.yaml` |
| **Docker** | Host file mounted to `/home/node/app/config/config.yaml` |

## Environment Variables and CLI Arguments

Every `config.yaml` key can be overridden without modifying the file. Precedence from highest to lowest:

1. **CLI launch flags**
2. **`LUKER_*` environment variables** (compact or snake_case)
3. **`SILLYTAVERN_*` environment variables** (compact or snake_case)
4. **`config.yaml` on disk**

Dot-separated keys convert dots to underscores and uppercase all letters; camelCase boundaries can be written compactly or split with underscores. For example, `disableUpdateCheck` accepts `LUKER_DISABLEUPDATECHECK`, `LUKER_DISABLE_UPDATE_CHECK`, `SILLYTAVERN_DISABLEUPDATECHECK`, and `SILLYTAVERN_DISABLE_UPDATE_CHECK` in that precedence order; `requestProxy.enabled` maps to `LUKER_REQUESTPROXY_ENABLED` or `LUKER_REQUEST_PROXY_ENABLED`. Array values accept JSON arrays such as `LUKER_WHITELIST='["::1","127.0.0.1","192.168.0.0/16"]'`.

Common CLI launch flags:

| Flag | Equivalent Key | Example |
| --- | --- | --- |
| `--port` | `port` | `--port=9000` |
| `--listen` | `listen` | `--listen` |
| `--dataRoot` | `dataRoot` | `--dataRoot=./my-data` |
| `--configPath` | — | `--configPath=./custom-config.yaml` |
| `--whitelist` | `whitelistMode` | `--whitelist=false` |
| `--basicAuthMode` | `basicAuthMode` | `--basicAuthMode` |
| `--requestProxyEnabled` | `requestProxy.enabled` | `--requestProxyEnabled` |
| `--requestProxyUrl` | `requestProxy.url` | `--requestProxyUrl=http://127.0.0.1:7890` |
| `--browserLaunchEnabled` | `browserLaunch.enabled` | `--browserLaunchEnabled=false` |

Active environment and CLI overrides are displayed beneath affected fields in the [Admin Panel](/getting-started/deployment/admin-panel#live-vs-restart).

## Core Server & Networking

### Data Directory

**Admin Panel:** **Config → Raw YAML** (restart required).

```yaml
dataRoot: ./data
```

Root directory for all user data (character cards, chats, presets, world info, backups). In multi-user mode, each user lives in `<dataRoot>/<handle>/`.

### Port, Listening, and Protocols

**Admin Panel:** **Config → Network & Proxy → Server Listening** (restart required).

```yaml
port: 8000
listen: false
listenAddress:
  ipv4: 0.0.0.0
  ipv6: "[::]"
protocol:
  ipv4: true
  ipv6: false
```

`listen: true` accepts connections beyond localhost. At least one of `protocol.ipv4` or `protocol.ipv6` must be `true` or `auto`.

### Low-Level HTTP & DNS Options

**Admin Panel:** **Config → Raw YAML** (restart required).

```yaml
dnsPreferIPv6: false
heartbeatInterval: 0
enableKeepAlive: false
```

- `dnsPreferIPv6`: prefers IPv6 DNS resolution results.
- `heartbeatInterval`: interval in seconds for writing a heartbeat file used by Docker healthchecks (`0` disables).
- `enableKeepAlive`: enables global HTTP/HTTPS keep-alive.

### Browser Auto-Launch

**Admin Panel:** **Config → Network & Proxy → Browser Launch** (restart required).

```yaml
browserLaunch:
  enabled: true
  browser: default
  hostname: auto
  port: -1
  avoidLocalhost: false
```

`browser` accepts `default`, `chrome`, `firefox`, or `edge`. `port: -1` reuses the server port.

### SSL/TLS

**Admin Panel:** **Config → Raw YAML** (restart required).

```yaml
ssl:
  enabled: false
  certPath: "./certs/cert.pem"
  keyPath: "./certs/privkey.pem"
  keyPassphrase: ""
```

Enables direct HTTPS in Luker. For passphrase security, prefer `LUKER_SSL_KEYPASSPHRASE` / `SILLYTAVERN_SSL_KEYPASSPHRASE`.

### Outbound Proxy

**Admin Panel:** **Config → Network & Proxy → Outbound Proxy** (restart required).

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

`url` supports `http://`, `https://`, `socks://`, `socks4://`, `socks4a://`, `socks5://`, `socks5h://`, and `pac+*://`.

### Forwarded IP Headers

**Admin Panel:** **Config → Network & Proxy → Forwarded IP Headers** (live reload).

```yaml
forwardedHeaders:
  xRealIp: true
  xForwardedFor: true
  cfConnectingIp: false
  requireTrustedProxy: true
  trustedProxies:
    - ::1
    - 127.0.0.1
```

Controls which reverse-proxy headers Luker trusts when resolving client IP addresses for whitelisting, rate limiting, and access logs. Enable `cfConnectingIp` behind Cloudflare Tunnel; add remote proxy or container subnets to `trustedProxies` when `requireTrustedProxy: true`.

### CORS & CORS Proxy

**Admin Panel:** **Config → Raw YAML** (restart required).

```yaml
enableCorsProxy: false
cors:
  enabled: true
  origin:
    - "null"
  methods:
    - "OPTIONS"
  allowedHeaders: []
  exposedHeaders: []
  credentials: false
  maxAge: null
```

`enableCorsProxy` exposes a server CORS forwarding endpoint; `cors` configures global route CORS headers.

## Authentication and Multi-User

### Basic Authentication

**Admin Panel:** **Config → Security & Access → HTTP Basic Auth** (`basicAuthMode` and `perUserBasicAuth` require restart; `basicAuthUser` applies immediately).

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

### Multi-User Mode

**Admin Panel:** **Config → Security & Access → Accounts & Sessions** (`enableUserAccounts` requires restart; `enableDiscreetLogin` applies immediately).

```yaml
enableUserAccounts: false
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`: enables per-user login accounts and isolated `<dataRoot>/<handle>/` folders.
- `enableDiscreetLogin`: hides the account list on the login screen.
- `perUserBasicAuth`: validates HTTP Basic Auth credentials against each Luker account's handle and password.

Configure self-registration, GitHub OAuth, and Discord OAuth in **Admin Panel → Server → Auth & Limits**; see [Auth and Quotas](/getting-started/deployment/auth-and-quota) and [Authentication and Security](/getting-started/deployment/authentication).

### Password Reset

```bash
# Reset user password
node recover.js <username> <new-password>

# Example: reset default-user's password
node recover.js default-user myNewPassword

# Omit password to clear it
node recover.js default-user
```

Run from the Luker project root directory; the server can be stopped while running it.

### SSO (Single Sign-On)

**Admin Panel:** **Config → Raw YAML** (restart required).

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
  trustedProxies:
    - ::1
    - 127.0.0.1
```

Auto-signs in existing accounts from `Remote-User` (Authelia) or `X-Authentik-Username` (Authentik) when requests come from `sso.trustedProxies`. See [Authentication and Security](/getting-started/deployment/authentication#sso).

### Host Whitelist

**Admin Panel:** **Config → Security & Access → Host Whitelist** (restart required).

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

Restricts allowed `Host` header values using bare hostnames (`luker.example.com`) or leading-dot subdomain suffixes (`.example.com`).

## Security Settings

### IP Whitelist

**Admin Panel:** **Config → Security & Access → IP Whitelist** (restart required).

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

::: warning Disabling the whitelist can cause the process to exit
Setting `listen: true` with `whitelistMode: false` requires another protection layer or Luker exits on startup (the Admin Panel blocks saving unsafe combinations before writing):

- Enable `basicAuthMode` and configure `basicAuthUser` — see [Authentication and Security](/getting-started/deployment/authentication).
- Enable `enableUserAccounts: true` **and** set a password for every admin user via `node recover.js default-user <password>`.
- Set `securityOverride: true` (local debugging only; never use on public networks).
:::

### Session, CSRF, and Rate Limiting

**Admin Panel:** `sessionTimeout` in **Config → Security & Access → Accounts & Sessions**; `disableCsrfProtection`, `securityOverride`, and `rateLimiting` in **Config → Raw YAML** (restart required).

```yaml
sessionTimeout: -1
disableCsrfProtection: false
securityOverride: false

rateLimiting:
  preferRealIpHeader: false
  basicAuthMaxAttempts: 5
  accountsLoginMaxAttempts: 5
  accountsRecoverMaxAttempts: 5
  accountsResetMaxAttempts: 5
```

- `sessionTimeout`: `-1` never expires, `0` expires when browser closes, positive integer = seconds of inactivity.
- `rateLimiting.preferRealIpHeader`: set to `true` behind a reverse proxy so rate limits count by real client IP instead of proxy IP; set any `*MaxAttempts` key to `0` to disable that limiter.

### Private Address Access (SSRF Protection)

**Admin Panel:** **Config → Security & Access → Private Address Access** (restart required).

```yaml
privateAddressWhitelist:
  mode: auto
  allowUnresolvedHosts: false
  allowedRanges:
    - 127.0.0.0/8
    - ::1/128
```

In `auto` mode, SSRF blocking activates whenever `listen: true` or `enableUserAccounts: true`. Add LAN or overlay CIDRs (such as `192.168.0.0/16` or `100.64.0.0/10`) to `allowedRanges` to reach private-network model servers.

### Sync Private Addresses {#sync-private-addresses}

**Admin Panel:** **Config → Security & Access → Private Address Access → Allow private sync targets for non-admins** (live reload).

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

Permits non-admin accounts on multi-user installs to point LAN or S3 sync at private, loopback, or link-local targets. Administrators and single-user installs are exempt. See [Sync](/operations/sync/), [LAN Sync](/operations/sync/lan-sync), and [S3 Sync](/operations/sync/s3-sync).

### Import Domain Whitelist and API Key Exposure

**Admin Panel:** **Config → Imports & Resources** (live reload; `skipContentCheck` requires restart).

```yaml
whitelistImportDomains:
  - cdn.discordapp.com
  - files.catbox.moe
  - raw.githubusercontent.com
enableDownloadableTokenizers: true
allowKeysExposure: false
skipContentCheck: false
```

`whitelistImportDomains` governs URL imports and redirect hops; administrators can also approve unlisted domains inline during import via **Allow once** or **Always allow**.

## Backup and Storage

**Admin Panel:** **Admin Panel → Server → Backup Settings** (live reload + **Clean up old backups**). See [Admin Panel › Backup Settings](/getting-started/deployment/admin-panel#backup-settings).

```yaml
backups:
  allowFullDataBackup: true
  common:
    numberOfBackups: 50
  chat:
    enabled: true
    checkIntegrity: true
    maxTotalBackups: -1
    throttleInterval: 600000
```

- `numberOfBackups`: backups kept per chat and settings file.
- `maxTotalBackups`: per-user total chat backup cap (`-1` = unlimited).
- `throttleInterval`: minimum milliseconds between automatic chat backups per user (`600000` = 10 minutes).
- `checkIntegrity`: validates chat integrity before saving.
- `allowFullDataBackup`: permits full-data ZIP downloads.

## Storage Backend

**Admin Panel:** **Admin Panel → Server → Storage Backend** (connection pool/retry tuning keys in **Raw YAML**). See [Admin Panel › Storage Backend](/getting-started/deployment/admin-panel#storage-backend).

```yaml
storage:
  mode: fs
  acquireTimeoutMs: 30000
  failFast: false
  retries:
    transient: 3
  mysql:
    url: mysql://user:pass@host:3306/luker
    poolSize: 10
  postgres:
    url: postgresql://user:pass@host:5432/luker
    poolSize: 10
```

- `fs` (default): per-file storage under `<dataRoot>/<handle>/`.
- `sqlite`: per-user `luker-storage.sqlite` under `<dataRoot>/<handle>/`.
- `mysql`: shared MySQL 8.0+ database keyed by `handle`.
- `postgres`: shared PostgreSQL 14+ database keyed by `handle`.
- `acquireTimeoutMs`, `failFast`, `retries.transient`: pool acquisition timeout (ms), startup DB connectivity check, and exponential-backoff retries on transient SQL errors for `mysql` / `postgres`.

Use **Admin Panel → Server → Storage Backend** or `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>` to migrate existing users before switching engines. The desktop app supports `fs`, `mysql`, and `postgres`; in Termux, run `npm run storage:install-sqlite` before enabling `sqlite`.

## Performance, Media, and Logs

**Admin Panel:** **Config → Media, Performance & Logs** (`thumbnails.*`, `performance.requestCompression.*`, and `logging.minLogLevel` apply immediately; `uploads.maxFileSizeMb`, character caches, frontend bundling, and `logging.enableAccessLog` require restart). `thumbnails.dimensions`, `thumbnails.imageVariants`, `cacheBuster`, `requestInspector`, and `generationAckGraceMs` are edited in **Raw YAML**.

```yaml
uploads:
  maxFileSizeMb: 500

thumbnails:
  enabled: true
  format: jpg
  quality: 95
  dimensions:
    bg: [160, 90]
    avatar: [96, 144]
    persona: [96, 144]
  imageVariants:
    enabled: true
    webpQuality: 84

performance:
  lazyLoadCharacters: true
  memoryCacheCapacity: auto
  useDiskCache: true
  bundleFrontend: true
  requestCompression:
    enabled: false
    minPayloadSize: 256kb
    maxPayloadSize: 8mb
    timeout: 4000

cacheBuster:
  enabled: false
  userAgentPattern: ""

logging:
  enableAccessLog: true
  minLogLevel: 0

requestInspector:
  ttlMs: 7200000
  cleanupIntervalMs: 300000
  byteBudgetBytes: auto

disableUpdateCheck: false
generationAckGraceMs: 15000
```

- `uploads.maxFileSizeMb`: single-file upload limit in MB (`0` = unlimited).
- `thumbnails.imageVariants`: enables on-the-fly WebP negotiation and width resizing for static user images.
- `performance.memoryCacheCapacity`: `auto`, byte size (e.g. `100mb`), or `0` to disable.
- `performance.requestCompression`: gzip-compresses large client-to-server request bodies.
- `logging.minLogLevel`: `0` DEBUG, `1` INFO, `2` WARN, `3` ERROR.
- `requestInspector`: in-memory request record retention; see [Request Inspector](/operations/diagnostics/request-inspector#record-retention).
- `disableUpdateCheck`: disables startup and client version checks (also in **Config → Extensions & Plugins**).
- `generationAckGraceMs`: grace period in milliseconds before persisting an unacknowledged generation (`>= 1000`).

## AI Provider Defaults

**Admin Panel:** **Config → AI Providers** (all fields live except `nanogpt.useDirectApi`, which requires restart); `requestOverrides` in **Config → Raw YAML** (live).

```yaml
promptPlaceholder: "[Start a new chat]"

claude:
  enableSystemPromptCache: false
  cachingAtDepth: -1
  extendedTTL: false
  enableAdaptiveThinking: false

gemini:
  apiVersion: v1beta
  thoughtSignatures: true
  enableSystemPromptCache: false
  enableHistoryCache: false
  cacheKeepRecentTurns: 2
  image:
    personGeneration: allow_adult

ollama:
  keepAlive: -1
  batchSize: -1

openai:
  randomizeUserId: false
  captionSystemPrompt: ""

mistral:
  enablePrefix: false

nanogpt:
  useDirectApi: false

deepl:
  formality: default

requestOverrides: []
```

For full field descriptions and sentinel values (`-1`, `0`), see [Admin Panel › AI Providers](/getting-started/deployment/admin-panel#ai-providers). Per-profile settings in [API Connections](/core/connections) take precedence where supported.

## Plugin and Extension Settings

**Admin Panel:** `extensions.*`, `git.backend`, `enableServerPlugins`, and `enableServerPluginsAutoUpdate` in **Config → Extensions & Plugins**; directory paths in **Config → Raw YAML** (restart required).

```yaml
extensions:
  enabled: true
  autoUpdate: true
  models:
    autoDownload: true

git:
  backend: auto

enableServerPlugins: false
enableServerPluginsAutoUpdate: true
serverPluginsPath: ./plugins
globalExtensionsPath: ./public/scripts/extensions/third-party
```

## Related Pages

- [Admin Panel](/getting-started/deployment/admin-panel) — Full field-by-field reference for the Visual Config Center, Raw YAML editor, Backup Settings, and Storage Backend
- [Authentication and Security](/getting-started/deployment/authentication) — Basic Auth, multi-user accounts, password reset, and SSO
- [LAN Access](/getting-started/deployment/lan-access) — Reaching Luker from devices on the same network
- [Remote Access](/getting-started/deployment/remote-access) — Reverse proxies and tunnels for public access
- [Server Plugins](/getting-started/deployment/server-plugins) — Enabling and managing backend plugins

:::
