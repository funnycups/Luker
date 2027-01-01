# Admin Panel

::: tip What the Admin Panel Controls
Change server settings visually, edit `config.yaml` in the browser, manage automatic backups, migrate storage engines, install server plugins, and administer users, OAuth login, quotas, and announcements.
:::

::: quick

## Step 1: Open the Admin Panel {#quick-open}

1. Click **User Settings** in the top bar, then click **Admin Panel**.
2. Click **Server** at the top of the panel.

You can open the **Admin Panel** right away in single-user mode; in multi-user mode, sign in with an administrator account.

![Admin Panel Server menu showing Auth & Limits, Announcements, Storage Management, Backup Settings, Server Plugins, Config, and Storage Backend](/images/admin-panel/01-admin-server-menu.png)

## Step 2: Search and Update a Setting {#quick-config}

1. Click **Config**.
2. Enter a keyword in the search box (for example `proxy`, `LAN`, `port`, or `whitelist`) and click a matching result to jump straight to that setting, or open one of the category cards below.
3. Update the setting and click **Save**.

![Visual Config center showing search bar, Raw YAML button, and six setting categories](/images/admin-panel/02-config-center-hub.png)

## Step 3: Restart When Marked {#quick-restart}

- Settings without a badge take effect immediately after clicking **Save**.
- Settings marked **Restart required** display a pending-restart banner at the top of **Config**. Quit and relaunch Luker, or restart the terminal process or Docker container to apply them.

![Network & Proxy config page showing the expanded pending-restart banner and Restart required badges](/images/admin-panel/03-config-section-pending.png)

## Common Server Menu Entries {#quick-other}

- **Manage automatic backups and prune old files**: click **Backup Settings**.
- **Switch to SQLite, MySQL, or PostgreSQL storage**: click **Storage Backend**.
- **Install server plugins from Git URLs**: click **Server Plugins**.
- **Edit the full `config.yaml` file directly**: open **Config**, then click **Raw YAML** in the top-right corner.

## Verify {#quick-verify}

Confirm the save notification appears at the bottom of the page. For settings marked **Restart required**, restart Luker and confirm the pending-restart banner disappears.

:::

::: full

The Admin Panel lives inside the unified **Account** window under **User management**. Open **User Settings → Admin Panel**, or open **User Settings → Account → User management**.

In single-user mode (`enableUserAccounts: false`), the local user has administrator access and can open the Admin Panel immediately. In multi-user mode, only administrator accounts see it. Use the top segment toggle to switch between **Users** and **Server**.

![Admin Panel Server menu showing Auth & Limits, Announcements, Storage Management, Backup Settings, Server Plugins, Config, and Storage Backend](/images/admin-panel/01-admin-server-menu.png)

## Visual Server Config Center {#visual-config-center}

Open **User Settings → Admin Panel → Server → Config** to configure commonly used `config.yaml` keys through validated forms.

![Visual Config center showing search bar, Raw YAML button, and six setting categories](/images/admin-panel/02-config-center-hub.png)

### Cross-Category Search and Hidden Fields

Type any UI label, keyword, or `config.yaml` dot-key into <strong>Search settings or config.yaml keys...</strong> to jump straight to that setting.

When a matching setting is currently hidden because its parent switch is off (for example searching `requestProxy.url` while **Enable outbound proxy** is disabled), clicking the search result scrolls to the controlling parent switch, highlights it, and shows an inline banner naming the target setting that appears once the parent switch is enabled.

### Imports & Resources

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Import domain whitelist**<br>`whitelistImportDomains` | Live | Allowed hosts for URL imports. Accepts bare hostnames or full `http://` / `https://` URLs and extracts the hostname automatically; rejects ports and credentials. Supports comma- or newline-separated batch entry. Default: `cdn.discordapp.com`, `files.catbox.moe`, `raw.githubusercontent.com`. |
| **Allow downloadable tokenizers**<br>`enableDownloadableTokenizers` | Live | Downloads model tokenizer files on demand for local token counting. Default: `true`. |
| **Allow API key exposure**<br>`allowKeysExposure` | Live | Allows the server API to return stored API keys in plaintext to authenticated clients and extensions. Default: `false`. |
| **Skip default content check**<br>`skipContentCheck` | Restart | Skips seeding missing default content files at startup. Default: `false`. |

::: tip Approving Import Domains Inline
When an administrator imports a card or asset from a URL whose host (or redirect target) is outside `whitelistImportDomains`, Luker prompts to choose **Allow once** or **Always allow**. **Always allow** appends the normalized hostname to `config.yaml` and hot-reloads immediately. Unencrypted `http://` links display a transport warning; if `whitelistImportDomains` is controlled by an environment variable, **Always allow** is disabled while **Allow once** remains available.
:::

### Network & Proxy

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Enable outbound proxy**<br>`requestProxy.enabled` | Restart | Routes outbound server HTTP/API requests through a proxy. Default: `false`. |
| **Proxy URL**<br>`requestProxy.url` | Restart | Shown when outbound proxy is enabled. Masked password field; supports `http`, `https`, `socks`, `socks4`, `socks4a`, `socks5`, `socks5h`, and `pac+http(s)/file/data/ftp`. Default: `socks5://username:password@example.com:1080`. |
| **Proxy bypass list**<br>`requestProxy.bypass` | Restart | Shown when outbound proxy is enabled. Hostnames, IPs, or wildcards sent directly without the proxy. Default: `localhost`, `127.0.0.1`. |
| **Listen on external interfaces**<br>`listen` | Restart | Binds to LAN/external interfaces instead of loopback only. Default: `false`. |
| **Server port**<br>`port` | Restart | TCP port (`1`–`65535`). Default: `8000`. |
| **IPv4 protocol**<br>`protocol.ipv4` | Restart | `Enabled`, `Disabled`, or `Auto`. At least one of IPv4 or IPv6 must stay enabled or auto. Default: `true`. |
| **IPv6 protocol**<br>`protocol.ipv6` | Restart | `Enabled`, `Disabled`, or `Auto`. At least one of IPv4 or IPv6 must stay enabled or auto. Default: `false`. |
| **IPv4 listen address**<br>`listenAddress.ipv4` | Restart | Shown when external listening is on and IPv4 is not disabled. Default: `0.0.0.0`. |
| **IPv6 listen address**<br>`listenAddress.ipv6` | Restart | Shown when external listening is on and IPv6 is not disabled. Default: `[::]`. |
| **Open browser on startup**<br>`browserLaunch.enabled` | Restart | Automatically opens Luker in a browser on server start. Default: `true`. |
| **Browser choice**<br>`browserLaunch.browser` | Restart | Shown when browser launch is on. `System default`, `Chrome`, `Firefox`, or `Edge`. Default: `default`. |
| **Browser launch hostname**<br>`browserLaunch.hostname` | Restart | Shown when browser launch is on. Use `auto` or an explicit hostname. Default: `auto`. |
| **Browser launch port**<br>`browserLaunch.port` | Restart | Shown when browser launch is on. **Match server port** (`-1`) or custom port (`1`–`65535`). Default: `-1`. |
| **Avoid localhost in launch URL**<br>`browserLaunch.avoidLocalhost` | Restart | Shown when browser launch is on. Opens `127.0.0.1` instead of `localhost`. Default: `false`. |
| **Trust X-Real-IP header**<br>`forwardedHeaders.xRealIp` | Live | Reads client IP from reverse-proxy `X-Real-IP` header. Default: `true`. |
| **Trust X-Forwarded-For header**<br>`forwardedHeaders.xForwardedFor` | Live | Reads client IP from `X-Forwarded-For` header. Default: `true`. |
| **Trust CF-Connecting-IP header**<br>`forwardedHeaders.cfConnectingIp` | Live | Reads client IP from Cloudflare `CF-Connecting-IP` header. Default: `false`. |
| **Require trusted proxy for forwarded headers**<br>`forwardedHeaders.requireTrustedProxy` | Live | Accepts forwarded IP headers only when the socket peer matches **Trusted proxies**. Default: `true`. |
| **Trusted proxies**<br>`forwardedHeaders.trustedProxies` | Live | IP addresses, CIDR ranges, or `*` (trust every proxy). Default: `::1`, `127.0.0.1`. |

### Security & Access

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Enable multi-user accounts**<br>`enableUserAccounts` | Restart | Enables login accounts with separate `<dataRoot>/<handle>/` directories and roles. Default: `false`. |
| **Discreet login**<br>`enableDiscreetLogin` | Live | Shown when multi-user accounts are on. Hides the account list on the login page. Default: `false`. |
| **Session timeout**<br>`sessionTimeout` | Restart | **Never expire** (`-1`), **Expire when browser closes** (`0`), or custom positive seconds (shows human-readable duration hint). Default: `-1`. |
| **Enable IP whitelist**<br>`whitelistMode` | Restart | Restricts access to client IPs matching **Allowed IP patterns**. Default: `true`. |
| **Allowed IP patterns**<br>`whitelist` | Restart | Shown when IP whitelist is on. Single IPs, CIDR ranges (e.g. `192.168.0.0/16`), intervals, or wildcards. Default: `::1`, `127.0.0.1`. |
| **Check forwarded IPs against whitelist**<br>`enableForwardedWhitelist` | Restart | Shown when IP whitelist is on. Validates forwarded proxy client IPs against `whitelist`. Default: `true`. |
| **Allow Docker bridge hosts**<br>`whitelistDockerHosts` | Restart | Shown when IP whitelist is on. Automatically permits private Docker bridge host addresses. Default: `true`. |
| **Enable HTTP Basic Auth**<br>`basicAuthMode` | Restart | Requires HTTP Basic Authentication before accessing the server. Default: `false`. |
| **Per-user Basic Auth**<br>`perUserBasicAuth` | Restart | Shown when both Basic Auth and multi-user accounts are on. Matches each Luker account's handle and password. Default: `false`. |
| **Basic Auth username**<br>`basicAuthUser.username` | Live | Shown when Basic Auth is on and per-user mode is off. Default: `user`. |
| **Basic Auth password**<br>`basicAuthUser.password` | Live | Shown when Basic Auth is on and per-user mode is off. Masked password input with reveal button. Default: `password`. |
| **Enforce Host header whitelist**<br>`hostWhitelist.enabled` | Restart | Rejects HTTP requests whose `Host` header is unlisted. Default: `false`. |
| **Scan suspicious Host headers**<br>`hostWhitelist.scan` | Restart | Logs warnings for unexpected `Host` headers even while enforcement is off. Default: `true`. |
| **Allowed Host patterns**<br>`hostWhitelist.hosts` | Restart | Shown when enforcement or scanning is on. Bare hostnames (`luker.example.com`) or leading-dot subdomain suffixes (`.example.com`), without scheme, port, or path. Default: `[]`. |
| **Block private outbound addresses**<br>`privateAddressWhitelist.mode` | Restart | SSRF protection: `Auto` (active when `listen` or `enableUserAccounts` is enabled), `Enabled`, or `Disabled`. Default: `auto`. |
| **Allow unresolved hostnames**<br>`privateAddressWhitelist.allowUnresolvedHosts` | Restart | Shown when SSRF protection is not disabled. Permits outbound requests if DNS resolution fails. Default: `false`. |
| **Allowed private IP ranges**<br>`privateAddressWhitelist.allowedRanges` | Restart | Shown when SSRF protection is not disabled. Private IPs or CIDR ranges allowed for outbound calls (e.g. local inference servers on LAN). Default: `127.0.0.0/8`, `::1/128`. |
| **Allow private sync targets for non-admins**<br>`sync.allowPrivateAddressesForUsers` | Live | Permits non-admin multi-user accounts to configure LAN or S3 sync targeting private addresses. Default: `false`. |

### Extensions & Plugins

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Enable UI extensions**<br>`extensions.enabled` | Live | Loads browser UI extensions. Refresh the browser page after saving. Default: `true`. |
| **Auto-update UI extensions**<br>`extensions.autoUpdate` | Live | Shown when UI extensions are on. Checks and updates installed UI extensions automatically. Default: `true`. |
| **Auto-download extension models**<br>`extensions.models.autoDownload` | Live | Permits extensions to download required HuggingFace ONNX models automatically. Default: `true`. |
| **Enable server plugins**<br>`enableServerPlugins` | Restart | Loads backend Node.js plugins on startup. Executes arbitrary backend code—enable only for trusted plugins. Default: `false`. |
| **Auto-update server plugins**<br>`enableServerPluginsAutoUpdate` | Restart | Shown when server plugins are on. Pulls updates for Git-based server plugins on startup. Default: `true`. |
| **Git backend**<br>`git.backend` | Live | `Auto` (prefer system git, fall back to built-in), `System git`, or `Built-in git`. Default: `auto`. |
| **Disable update check**<br>`disableUpdateCheck` | Live | Disables startup and client version checks (useful for Nix or system package installs). Default: `false`. |

### AI Providers

Server-level provider defaults below apply when not overridden by per-profile settings in [API Connections](/core/connections).

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Claude system prompt cache**<br>`claude.enableSystemPromptCache` | Live | Caches the system prompt prefix on supported Claude requests. Default: `false`. |
| **Claude extended cache TTL**<br>`claude.extendedTTL` | Live | Requests 1-hour prompt cache TTL instead of the default 5 minutes. Default: `false`. |
| **Claude history cache depth**<br>`claude.cachingAtDepth` | Live | Toggle + depth integer (`-1` disabled, `0` or higher = depth from end of history). Default: `-1`. |
| **Claude adaptive thinking**<br>`claude.enableAdaptiveThinking` | Live | Enables adaptive thinking mode on supported Claude models. Default: `false`. |
| **Gemini API version**<br>`gemini.apiVersion` | Live | `v1beta` or `v1alpha`. Default: `v1beta`. |
| **Gemini thought signatures**<br>`gemini.thoughtSignatures` | Live | Attaches thought signature tokens when converting supported Gemini requests. Default: `true`. |
| **Gemini system prompt cache**<br>`gemini.enableSystemPromptCache` | Live | Caches the system prompt prefix for OpenRouter Gemini requests. Default: `false`. |
| **Gemini history breakpoint cache**<br>`gemini.enableHistoryCache` | Live | Enables explicit chat history cache breakpoints for OpenRouter Gemini requests. Default: `false`. |
| **Gemini uncached recent turns**<br>`gemini.cacheKeepRecentTurns` | Live | Shown when Gemini history breakpoint cache is on. Positive integer (`>= 1`). Default: `2`. |
| **Gemini image person policy**<br>`gemini.image.personGeneration` | Live | `API default` (`""`), `allow_adult`, `allow_all`, or `dont_allow`. Default: `allow_adult`. |
| **Ollama keep-alive**<br>`ollama.keepAlive` | Live | **Keep loaded in memory** (`-1`), **Unload immediately** (`0`), or custom seconds (`>= 1`). Default: `-1`. |
| **Ollama batch size**<br>`ollama.batchSize` | Live | **Model default** (`-1`) or custom positive integer (`num_batch`, typically a power of two). Default: `-1`. |
| **Randomize OpenAI user ID**<br>`openai.randomizeUserId` | Live | Sends a randomized user identifier with OpenAI requests. Default: `false`. |
| **OpenAI caption system prompt**<br>`openai.captionSystemPrompt` | Live | Optional system prompt prepended to OpenAI image captioning requests. Default: `""`. |
| **Mistral assistant prefix**<br>`mistral.enablePrefix` | Live | Enables prefill on the trailing assistant message in Mistral requests. Default: `false`. |
| **NanoGPT direct API host**<br>`nanogpt.useDirectApi` | Restart | Uses `api.nano-gpt.com` for larger requests and longer inference; keep off in IPv6-only environments. Default: `false`. |
| **DeepL formality**<br>`deepl.formality` | Live | `default`, `more`, `less`, `prefer_more`, or `prefer_less`. Default: `default`. |
| **Prompt placeholder text**<br>`promptPlaceholder` | Live | Placeholder inserted when strict prompt post-processing requires an opening user turn. Default: `[Start a new chat]`. |

### Media, Performance & Logs

| Setting & Key | Effect | Description & Default |
| --- | --- | --- |
| **Maximum upload file size**<br>`uploads.maxFileSizeMb` | Restart | Largest single uploaded file in MB (`0` = no limit). Default: `500`. |
| **Enable thumbnails**<br>`thumbnails.enabled` | Live | Generates resized thumbnails for avatars and media previews. Default: `true`. |
| **Thumbnail format**<br>`thumbnails.format` | Live | Shown when thumbnails are on. `WebP`, `JPG`, or `PNG` for newly generated thumbnails. Default: `webp`. |
| **Thumbnail quality**<br>`thumbnails.quality` | Live | Shown when thumbnails are on and format is `WebP` or `JPG`, from `1` to `100`. Default: `95`. |
| **Lazy-load characters**<br>`performance.lazyLoadCharacters` | Restart | Defers full character card loading to speed up large libraries. Default: `true`. |
| **Memory cache capacity**<br>`performance.memoryCacheCapacity` | Restart | `auto` (scales with process memory ceiling), byte size such as `100mb`, or `0` to disable. Default: `auto`. |
| **Enable disk cache**<br>`performance.useDiskCache` | Restart | Caches parsed character card metadata on disk across restarts. Default: `true`. |
| **Bundle frontend assets**<br>`performance.bundleFrontend` | Restart | Serves content-hashed frontend bundles selected during startup. Default: `true`. |
| **Enable request compression**<br>`performance.requestCompression.enabled` | Live | Gzip-compresses large client-to-server request payloads (syncs to active browser session immediately). Default: `false`. |
| **Minimum payload size**<br>`performance.requestCompression.minPayloadSize` | Live | Shown when request compression is on. Size string such as `256kb`, or `0` for all sizes. Default: `256kb`. |
| **Maximum payload size**<br>`performance.requestCompression.maxPayloadSize` | Live | Shown when request compression is on. Size string such as `8mb`, or `0` for unlimited. Default: `8mb`. |
| **Compression timeout**<br>`performance.requestCompression.timeout` | Live | Shown when request compression is on. Maximum compression time in milliseconds (`>= 1`). Default: `4000`. |
| **Enable access log**<br>`logging.enableAccessLog` | Restart | Writes incoming HTTP requests to `access.log` and the server console. Default: `true`. |
| **Minimum log level**<br>`logging.minLogLevel` | Live | `DEBUG` (`0`), `INFO` (`1`), `WARN` (`2`), or `ERROR` (`3`). Default: `0` (`DEBUG`). |

## Live Reload, Restart Tracking, Safeguards, and Overrides {#live-vs-restart}

![Network & Proxy config page showing the expanded pending-restart banner and Restart required badges](/images/admin-panel/03-config-section-pending.png)

### Live Reload vs. Pending-Restart Tracking

- **Live fields** reload in memory immediately upon clicking **Save**.
- **Restart-required fields** display a **Restart required** badge next to their label. After saving, Luker compares the saved `config.yaml` against the values captured at process startup:
  - An inline note appears below each changed field showing `Running: <old> → After restart: <new>` (sensitive keys such as proxy URLs or passwords display `Saved value pending restart.`).
  - A collapsible warning banner at the top of **Config** and its category pages lists every pending setting with its diff and platform restart instructions.
  - A numeric badge appears on **Server → Config** and on each affected category card, persisting across browser reloads until Luker restarts.
  - Reverting a pending field back to its running value clears the banner, inline note, and badge automatically.

### Lossless Writes and Unsaved-Leave Guard

Structured form saves submit only modified keys and patch the YAML AST in place under a serialized write lock, preserving comments, key ordering, and unmanaged sections. Leaving a category or **Raw YAML** with unsaved edits prompts for confirmation before discarding changes.

### Startup Crash-Safety Rules

Both the visual forms and the **Raw YAML** editor reject two combinations that would cause Luker to exit on next startup:

1. **External listening with zero protection**: `listen: true` while `whitelistMode`, `basicAuthMode`, `enableUserAccounts`, and `securityOverride` are all `false`.
2. **Both IP protocols disabled**: `protocol.ipv4` and `protocol.ipv6` both set to `false`.

::: tip Switching From IP Whitelist to Login Authentication While Listening
When `listen` is already `true` and you want to turn off `whitelistMode` in favor of Basic Auth or multi-user accounts, enable **Enable HTTP Basic Auth** or **Enable multi-user accounts** in **Security & Access** first (or in the same save) before turning off **Enable IP whitelist**.
:::

### Environment Variable and CLI Launch Overrides

Precedence from highest to lowest:

1. **CLI launch arguments** (for example `--port=9000`, `--listen`, `--basicAuthMode`)
2. **`LUKER_*` environment variables** (compact or snake_case, e.g. `LUKER_DISABLEUPDATECHECK` or `LUKER_DISABLE_UPDATE_CHECK`)
3. **`SILLYTAVERN_*` environment variables** (compact or snake_case, e.g. `SILLYTAVERN_PORT`)
4. **`config.yaml` on disk**

Visual forms always edit `config.yaml` on disk. When a field is currently overridden by an environment variable or CLI flag, Luker displays the active override beneath that field (hiding values for sensitive keys such as `basicAuthUser.password` and `requestProxy.url`). Remove the external override and restart for the disk value to take effect.

## Raw YAML Editor {#raw-yaml}

Click **Raw YAML** in the top-right corner of **Config** to edit the full `config.yaml` file directly in the syntax-highlighted CodeMirror editor (with search and replace, folding, `Ctrl/Cmd + S` save, and theme sync).

![Raw YAML editor showing config.yaml path, syntax highlighting, Reload, and Save buttons](/images/admin-panel/04-config-raw-yaml.png)

### Settings Managed Through Raw YAML

| Section / Keys | Purpose | Effect |
| --- | --- | --- |
| `dataRoot`, `serverPluginsPath`, `globalExtensionsPath` | Root folders for user data, server plugins, and global third-party extensions. | Restart |
| `ssl.enabled`, `ssl.certPath`, `ssl.keyPath`, `ssl.keyPassphrase` | Direct HTTPS certificate and key configuration. | Restart |
| `enableCorsProxy`, `cors.*` | CORS proxy endpoint and global CORS origin/method/header policy. | Restart |
| `sso.autheliaAuth`, `sso.authentikAuth`, `sso.trustedProxies` | Reverse-proxy header auto-login for Authelia and Authentik. | Restart |
| `rateLimiting.*` | `preferRealIpHeader` plus max failed attempts for Basic Auth, account login, recovery, and reset. | Restart |
| `requestInspector.*` | `ttlMs`, `cleanupIntervalMs`, and `byteBudgetBytes` heap retention cap. | Restart |
| `storage.acquireTimeoutMs`, `storage.failFast`, `storage.retries.transient` | Pool acquire timeout, startup ping fail-fast, and transient SQL retry count for MySQL/PostgreSQL. | Restart |
| `thumbnails.dimensions`, `thumbnails.imageVariants` | Max thumbnail pixel dimensions (`bg`, `avatar`, `persona`) and on-the-fly WebP resizing. | Restart / Live |
| `cacheBuster.enabled`, `cacheBuster.userAgentPattern` | Clears browser cache on first load or image upload (requires localhost or HTTPS). | Restart |
| `requestOverrides` | Per-host custom HTTP headers for KoboldAI and Text Completion APIs. | Live |
| `dnsPreferIPv6`, `heartbeatInterval`, `enableKeepAlive`, `generationAckGraceMs` | IPv6 DNS preference, Docker healthcheck heartbeat file interval, HTTP keep-alive, and generation persistence grace period (`>= 1000` ms). | Restart |
| `disableCsrfProtection`, `securityOverride` | Emergency debugging overrides (never use on public networks). | Restart |

Saving parses and validates YAML syntax, runs the startup safety checks, reloads the config cache, and updates pending-restart indicators across the visual config center. Click **Reload** to re-read `config.yaml` from disk.

## Backup Settings {#backup-settings}

Open **User Settings → Admin Panel → Server → Backup Settings**, or click **Backup Settings** in the header of **User Settings → Account → Backup**.

![Backup Settings page showing Retention, Clean up old backups, Automatic Chat Backups, and Full Data Backup controls](/images/admin-panel/05-backup-settings.png)

| UI Control & Key | Default | What It Controls |
| --- | --- | --- |
| **Backups to keep per chat and settings file**<br>`backups.common.numberOfBackups` | `50` | Maximum backup files retained per chat and settings file (`>= 0`). |
| **Enable automatic chat backups**<br>`backups.chat.enabled` | `true` | Turns automatic chat backups on or off. |
| **Unlimited total chat backups** / **Maximum total chat backups per user**<br>`backups.chat.maxTotalBackups` | `-1` (unlimited) | Cap on total chat backups retained per user (`-1` = unlimited, or `>= 0`). |
| **Backup throttle interval**<br>`backups.chat.throttleInterval` | `600000` ms | Minimum interval in milliseconds between automatic chat backups per user. |
| **Check chat file integrity before saving**<br>`backups.chat.checkIntegrity` | `true` | Verifies chat file integrity before writing changes. |
| **Allow users to download full data backups**<br>`backups.allowFullDataBackup` | `true` | Enables or disables full-data ZIP downloads in **Account → Backup**. |

All changes write back to `config.yaml` losslessly and take effect immediately for subsequent backups.

### Cleaning Up Existing Backups Immediately

Lowering retention limits applies only to future backups until you prune disk files:

1. Adjust your retention numbers and click **Save** first (pruning is blocked while unsaved edits exist).
2. Click **Clean up old backups**.
3. Review the dry-run preview showing the exact number of files to delete and disk space to free across all users, then confirm **Clean up**.

## Storage Backend {#storage-backend}

Open **User Settings → Admin Panel → Server → Storage Backend** to inspect **Current Mode**, **Read-Only** status, and **Last Migration**, and migrate user data between engines:

| Mode | Storage Layout | Best Fit |
| --- | --- | --- |
| **Filesystem** (`fs`) | Individual JSONL/JSON files under `<dataRoot>/<handle>/` | Default single-user setup; easiest to inspect manually. |
| **SQLite** (`sqlite`) | One `luker-storage.sqlite` file per user under `<dataRoot>/<handle>/` | Single-file transactional storage without running a separate DB service. |
| **MySQL** (`mysql`) | Shared MySQL 8.0+ schema keyed by user `handle` | Multi-user instances already running MySQL. |
| **PostgreSQL** (`postgres`) | Shared PostgreSQL 14+ schema keyed by user `handle` | Multi-user instances already running PostgreSQL. |

Binary assets (avatars, character card PNGs, backgrounds, attachments, vector indexes, and extensions) always remain on disk in every mode; only structured documents (chats, settings, presets, world books, groups, stats, named docs) migrate into the database engine.

When targeting **MySQL** or **PostgreSQL**, enter the connection **URL** and optional **Pool size**, or leave them blank to reuse `storage.mysql.url` / `storage.postgres.url` from `config.yaml`. Clicking **Migrate Now** puts the server into read-only mode, shows live per-user progress and record counts, saves a permanent pre-migration backup under `<dataRoot>/_storage-migrations/`, switches the live engine, and writes `storage.mode` into `config.yaml`. If a run fails partway through, reopen **Storage Backend** to retry, which copies all users again, or click **Reset migration state** to start clean.

## Other Server Management Pages {#server-tools}

| Page | Capabilities |
| --- | --- |
| **System Overview** | Displays Node.js version, OS platform, uptime, server clock, totals (users, enabled, admins, password-protected, total storage, over-quota users, default quota), and clickable per-user storage quota bars. |
| **Security Status** | Audits **Admins without password**, **Disabled admins**, and **Disabled users**; click any handle chip to jump directly to that user's detail page. |
| **Auth & Limits** | Configures new-user default storage quota (unlimited or custom MB), login-page self-registration, GitHub OAuth (`Client ID`, `Client Secret`, auto-create), and Discord OAuth (`Client ID`, `Client Secret`, auto-create, server membership check, extra scopes, allowed server IDs, required role IDs). See [Auth and Quotas](/getting-started/deployment/auth-and-quota). |
| **Announcements** | Creates, edits, previews in Markdown (up to 10 000 characters), and deletes **Info**, **Warning**, and **Critical** notices. See [Announcements](/getting-started/deployment/announcements). |
| **Storage Management** | Opens the storage inspector scoped to any single user or **All Users**. See [Storage Inspector](/operations/sync/storage-inspector). |
| **Server Plugins** | Shows install path and installed directories, installs from Git URLs, updates, removes, and installs missing npm dependencies. When plugins are disabled, the top warning banner includes a **Configure** button that jumps straight to `enableServerPlugins` in **Config**. See [Server Plugins](/getting-started/deployment/server-plugins). |

## User Management {#user-management}

Switch the top toggle to **Users** under **User Settings → Admin Panel**:

- **Search and filter**: filter by display name or handle and switch between **All**, **Enabled**, **Disabled**, and **Admins**.
- **Create user**: click **New User**. Handles accept lowercase letters, numbers, and dashes (`a-z`, `0-9`, `-`) and are auto-suggested from the display name until manually edited.
- **User detail actions**:
  - Upload/crop or remove the user's custom avatar.
  - Toggle **Enabled** or **Admin** (disabling or demoting asks for confirmation).
  - Change display name, set or clear the password, or set **Storage Quota** to **Default** (from **Auth & Limits**) or custom MB.
  - Click **Backup, restore and migration** to open a data window scoped exclusively to that user.
  - Click **Delete user** (blocked for your own account), confirm by typing the exact handle, and optionally toggle **Also wipe user data.** to remove `<dataRoot>/<handle>/` from disk.

## Related Pages

- [Configuration](/getting-started/deployment/configuration) — Disk paths, environment variables, CLI flags, and full YAML reference
- [Authentication and Security](/getting-started/deployment/authentication) — Basic Auth, multi-user accounts, password reset, and SSO
- [Auth and Quotas](/getting-started/deployment/auth-and-quota) — Self-registration, GitHub/Discord OAuth, and user quotas
- [Announcements](/getting-started/deployment/announcements) — Broadcasting notices to multi-user accounts
- [Server Plugins](/getting-started/deployment/server-plugins) — Installing and managing backend plugins
- [Storage Inspector](/operations/sync/storage-inspector) — Auditing server and browser storage usage

:::
