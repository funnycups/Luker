# 基礎設定

::: tip 基礎設定的作用
透過[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)的視覺化設定頁、內建**原始 YAML** 編輯器或磁碟上的 `config.yaml`，管理網路存取、登入保護、出站代理、自動備份、儲存後端與伺服端預設參數。
:::

::: quick

## 第一步：確認是否需要修改設定 {#quick-scenarios}

僅在目前本機個人使用時無需修改設定，直接啟動即可。

需要調整網路存取、出站代理或登入保護時，開啟**使用者設定 → 管理面板 → 後端 → 設定**進行視覺化修改，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel)。

![視覺化設定中心總覽，展示搜尋欄、原始 YAML 入口與設定分類卡片](/images/admin-panel/02-config-center-hub.png)

## 第二步：依需求調整常用設定 {#quick-edit}

### 允許同一區域網路下的手機或平板存取 {#quick-lan}

1. 在**設定**中開啟**網路與代理**，開啟**監聽外部網路介面**並點擊**儲存**。
2. 返回**設定**並開啟**安全與存取**，在**允許的 IP 規則**中貼上 `192.168.0.0/16` 或 `10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16`，點擊**新增**後再點擊**儲存**。

主機區域網路 IP 查詢與 Docker 連接埠對應見[區域網路存取](/zh-TW/getting-started/deployment/lan-access)。

### 透過本機代理轉發 AI 介面請求 {#quick-proxy}

1. 在**設定**中開啟**網路與代理**，開啟**啟用出站代理**。
2. 在**代理網址**中填寫本機代理位址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:1080`，點擊**儲存**。

### 啟用登入密碼保護 {#quick-auth}

1. 在**設定**中開啟**安全與存取**，開啟**啟用 HTTP Basic Auth**。
2. 填寫 **Basic Auth 使用者名稱**與 **Basic Auth 密碼**，點擊**儲存**。

設定多使用者帳號或 HTTPS 公網存取，參閱[驗證與安全](/zh-TW/getting-started/deployment/authentication)與[遠端存取](/zh-TW/getting-started/deployment/remote-access)。

## 第三步：重新啟動服務並驗證 {#quick-verify}

上述網路與驗證選項均標註**需要重啟**，儲存後重啟 Luker 即可生效：

- **桌面端 App**：完全結束應用後重新啟動，Windows 右鍵系統匣圖示選擇結束，macOS 按 `Cmd + Q` 結束。
- **終端機執行**：按 `Ctrl + C` 停止服務，再重新執行 `luker` 或 `npm start`。
- **Docker 部署**：執行 `docker compose restart`。

重新開啟 Luker，進入**設定**確認頂部待重啟提示列已消失。

::: tip 無法透過瀏覽器存取時手動編輯
使用文字編輯器直接修改磁碟上的 `config.yaml`：
- **npm 或 Git 安裝**：Luker 專案目錄或全域 CLI 資料目錄下的 `config.yaml`
- **Windows 桌面端**：`%APPDATA%\Luker\config.yaml`
- **macOS 桌面端**：`~/Library/Application Support/Luker/config.yaml`
- **Linux 桌面端**：`~/.config/Luker/config.yaml`
- **Docker**：主機掛載到 `/home/node/app/config/config.yaml` 的檔案
:::

:::

::: full

Luker 的伺服端設定檔為 `config.yaml`，首次啟動若缺少該檔案則自動從 `default/config.yaml` 複製預設設定。

## 編輯方式與檔案路徑

### 在管理面板中編輯

服務執行時透過**使用者設定 → 管理面板 → 後端**修改設定：

- [視覺化設定中心](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)：**設定**頁依分類組織常用項並提供跨分類搜尋，支援無損保留註解寫回、啟動安全驗證、即時熱載入與待重啟追蹤。
- [原始 YAML 編輯器](/zh-TW/getting-started/deployment/admin-panel#raw-yaml)：**設定 → 原始 YAML** 提供完整程式碼編輯器與語法、安全驗證，用於編輯進階鍵。
- [備份設定](/zh-TW/getting-started/deployment/admin-panel#backup-settings)與[儲存後端](/zh-TW/getting-started/deployment/admin-panel#storage-backend)：專用管理自動備份保留策略、立即清理舊備份與資料庫儲存遷移。

### 磁碟 `config.yaml` 路徑速查

無介面預先設定、容器掛載或啟動失敗排查時可直接編輯磁碟檔案：

| 安裝方式 | 預設 `config.yaml` 路徑 |
| --- | --- |
| **Git Clone** | `<luker-repo>/config.yaml` |
| **npm 全域命令 `luker`** | macOS：`~/Library/Application Support/Luker/config.yaml`<br>Windows：`%LOCALAPPDATA%\Luker\Data\config.yaml`<br>Linux：`~/.local/share/Luker/config.yaml` |
| **桌面端 App** | macOS：`~/Library/Application Support/Luker/config.yaml`<br>Windows：`%APPDATA%\Luker\config.yaml`<br>Linux：`~/.config/Luker/config.yaml` |
| **Docker** | 主機掛載到 `/home/node/app/config/config.yaml` 的檔案 |

## 環境變數與啟動參數覆寫

所有 `config.yaml` 鍵均可在不改檔案的前提下透過外部參數覆寫，優先級由高到低為：

1. **命令列啟動參數**
2. **`LUKER_*` 環境變數**
3. **`SILLYTAVERN_*` 環境變數**
4. **磁碟 `config.yaml`**

點分鍵將點號替換為底線並轉全大寫；駝峰詞邊界同時支援緊湊拼寫與底線分詞，以 `disableUpdateCheck` 為例，依優先級依序辨識 `LUKER_DISABLEUPDATECHECK`、`LUKER_DISABLE_UPDATE_CHECK`、`SILLYTAVERN_DISABLEUPDATECHECK` 與 `SILLYTAVERN_DISABLE_UPDATE_CHECK`；`requestProxy.enabled` 對應 `LUKER_REQUESTPROXY_ENABLED` 或 `LUKER_REQUEST_PROXY_ENABLED`。陣列類型傳入 JSON 陣列，例如 `LUKER_WHITELIST='["::1","127.0.0.1","192.168.0.0/16"]'`。

常用命令列啟動參數：

| 啟動參數 | 對應設定鍵 | 範例 |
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

生效中的環境變數與啟動參數覆寫會在[管理面板](/zh-TW/getting-started/deployment/admin-panel#live-vs-restart)對應欄位下方明確提示。

## 核心服務與網路設定

### 資料目錄

**管理面板入口**：**設定 → 原始 YAML**，修改後需要重啟。

```yaml
dataRoot: ./data
```

所有使用者資料如角色卡、聊天記錄、預設、世界書與備份的根目錄。多使用者模式下，每位使用者的資料存放在 `<dataRoot>/<handle>/` 子目錄中。

### 連接埠、監聽與通訊協定

**管理面板入口**：**設定 → 網路與代理 → 服務監聽**，修改後需要重啟。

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

`listen: true` 允許本機以外的裝置連線。`protocol.ipv4` 與 `protocol.ipv6` 至少保留一項為 `true` 或 `auto`。

### 底層 HTTP 與 DNS 選項

**管理面板入口**：**設定 → 原始 YAML**，修改後需要重啟。

```yaml
dnsPreferIPv6: false
heartbeatInterval: 0
enableKeepAlive: false
```

- `dnsPreferIPv6`：DNS 解析優先選用 IPv6 結果。
- `heartbeatInterval`：寫入 Docker 健康檢查心跳檔案的間隔秒數，`0` 為關閉。
- `enableKeepAlive`：全域開啟 HTTP/HTTPS Keep-Alive。

### 啟動時自動開啟瀏覽器

**管理面板入口**：**設定 → 網路與代理 → 瀏覽器啟動**，修改後需要重啟。

```yaml
browserLaunch:
  enabled: true
  browser: default
  hostname: auto
  port: -1
  avoidLocalhost: false
```

`browser` 可選 `default`、`chrome`、`firefox` 或 `edge`；`port: -1` 沿用伺服端監聽連接埠。

### SSL/TLS

**管理面板入口**：**設定 → 原始 YAML**，修改後需要重啟。

```yaml
ssl:
  enabled: false
  certPath: "./certs/cert.pem"
  keyPath: "./certs/privkey.pem"
  keyPassphrase: ""
```

由 Luker 直接提供 HTTPS 服務。私鑰通行片語建議改由 `LUKER_SSL_KEYPASSPHRASE` 或 `SILLYTAVERN_SSL_KEYPASSPHRASE` 環境變數注入。

### 出站代理

**管理面板入口**：**設定 → 網路與代理 → 出站代理**，修改後需要重啟。

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

`url` 支援 `http://`、`https://`、`socks://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://` 與 `pac+*://` 通訊協定。

### 轉發 IP 標頭

**管理面板入口**：**設定 → 網路與代理 → 轉發 IP 標頭**，儲存後即時生效。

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

控制 Luker 在白名單驗證、限流與存取日誌中信任哪些反向代理轉發的用戶端 IP 標頭。經由 Cloudflare Tunnel 存取時開啟 `cfConnectingIp`；反向代理位於獨立主機或容器網段時，將代理位址加入 `trustedProxies`。

### CORS 與 CORS 代理

**管理面板入口**：**設定 → 原始 YAML**，修改後需要重啟。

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

`enableCorsProxy` 開啟伺服端跨來源轉發端點，`cors` 控制全域路由回應標頭策略。

## 認證與多使用者

### 基礎認證

**管理面板入口**：**設定 → 安全與存取 → HTTP Basic Auth**，其中 `basicAuthMode` 與 `perUserBasicAuth` 需要重啟，使用者名稱與密碼儲存後即時生效。

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

### 多使用者模式

**管理面板入口**：**設定 → 安全與存取 → 帳號與工作階段**，其中 `enableUserAccounts` 需要重啟，`enableDiscreetLogin` 儲存後即時生效。

```yaml
enableUserAccounts: false
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`：啟用獨立登入帳號與 `<dataRoot>/<handle>/` 隔離目錄。
- `enableDiscreetLogin`：隱藏登入頁帳號清單，由使用者手動輸入帳號識別。
- `perUserBasicAuth`：依每個 Luker 使用者的帳號識別與密碼執行 HTTP Basic 認證。

自助註冊、GitHub OAuth 與 Discord OAuth 在**管理面板 → 後端 → 認證與限額**中設定，詳見[驗證與配額](/zh-TW/getting-started/deployment/auth-and-quota)與[驗證與安全](/zh-TW/getting-started/deployment/authentication)。

### 密碼重設

```bash
# 重設使用者密碼
node recover.js <使用者名稱> <新密碼>

# 例如重設 default-user 的密碼
node recover.js default-user myNewPassword

# 不提供密碼則清空密碼
node recover.js default-user
```

在 Luker 專案根目錄執行，服務停止狀態下亦可執行。

### SSO 單點登入

**管理面板入口**：**設定 → 原始 YAML**，修改後需要重啟。

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
  trustedProxies:
    - ::1
    - 127.0.0.1
```

當請求來自 `sso.trustedProxies` 時，透過 Authelia 的 `Remote-User` 或 Authentik 的 `X-Authentik-Username` 自動登入既有帳號，詳見[驗證與安全](/zh-TW/getting-started/deployment/authentication#sso-單點登入)。

### 主機白名單

**管理面板入口**：**設定 → 安全與存取 → Host 白名單**，修改後需要重啟。

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

透過裸網域如 `luker.example.com` 或前導點子域萬用字元如 `.example.com` 限制允許存取的 `Host` 請求標頭。

## 安全設定

### IP 白名單

**管理面板入口**：**設定 → 安全與存取 → IP 白名單**，修改後需要重啟。

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

::: warning 關閉白名單可能導致行程結束
同時開啟 `listen: true` 與關閉 `whitelistMode: false` 時，Luker 要求至少存在一層登入保護，否則啟動時直接終止行程；管理面板也會在儲存前攔截不安全組合：

- 啟用 `basicAuthMode` 並設定 `basicAuthUser`，詳見[驗證與安全](/zh-TW/getting-started/deployment/authentication)。
- 啟用 `enableUserAccounts: true` 並透過 `node recover.js default-user <密碼>` 為所有管理員設定密碼。
- 設定 `securityOverride: true`，僅限本機除錯，嚴禁用於公網環境。
:::

### 工作階段、CSRF 與限流

**管理面板入口**：`sessionTimeout` 在**設定 → 安全與存取 → 帳號與工作階段**；`disableCsrfProtection`、`securityOverride` 與 `rateLimiting` 在**設定 → 原始 YAML**，均需重啟生效。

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

- `sessionTimeout`：`-1` 永不過期，`0` 關閉瀏覽器過期，正整數為無操作過期秒數。
- `rateLimiting.preferRealIpHeader`：反向代理後設為 `true` 以依真實用戶端 IP 計數；任一 `*MaxAttempts` 設為 `0` 即關閉對應限流。

### 私有出站位址防護

**管理面板入口**：**設定 → 安全與存取 → 私有位址存取**，修改後需要重啟。

```yaml
privateAddressWhitelist:
  mode: auto
  allowUnresolvedHosts: false
  allowedRanges:
    - 127.0.0.0/8
    - ::1/128
```

`mode: auto` 在開啟外部監聽或啟用多使用者帳號時自動攔截未列入 `allowedRanges` 的私有出站請求。如需存取區域網路或私有組網中其他機器上的推論服務，將對應網段如 `192.168.0.0/16` 或 `100.64.0.0/10` 加入 `allowedRanges`。

### 同步私有位址 {#sync-private-addresses}

**管理面板入口**：**設定 → 安全與存取 → 私有位址存取 → 允許非管理員使用私有同步目標**，儲存後即時生效。

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

放行多使用者環境下的非管理員帳號向私有、環回或鏈路本地目標發起區域網路及 S3 同步連線；管理員與單使用者模式預設豁免。參閱[同步概覽](/zh-TW/operations/sync/)、[區域網路同步](/zh-TW/operations/sync/lan-sync)與 [S3 同步](/zh-TW/operations/sync/s3-sync)。

### 匯入網域白名單與 API 金鑰暴露

**管理面板入口**：**設定 → 匯入與資源**，除 `skipContentCheck` 需要重啟外其餘項均即時生效。

```yaml
whitelistImportDomains:
  - cdn.discordapp.com
  - files.catbox.moe
  - raw.githubusercontent.com
enableDownloadableTokenizers: true
allowKeysExposure: false
skipContentCheck: false
```

`whitelistImportDomains` 管控外部 URL 匯入與重新導向目標網域；管理員匯入未列入白名單的連結時也可在彈窗中選擇**僅此次允許**或**永久允許**。

## 備份與儲存

**管理面板入口**：**管理面板 → 後端 → 備份設定**，儲存後即時生效並提供**清理舊備份**，詳見[管理面板 › 備份設定](/zh-TW/getting-started/deployment/admin-panel#backup-settings)。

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

- `numberOfBackups`：每個聊天與設定檔案保留的備份數量。
- `maxTotalBackups`：每位使用者保留的聊天備份總量上限，`-1` 表示不限制。
- `throttleInterval`：每位使用者兩次自動聊天備份的最小間隔毫秒數，`600000` 為 10 分鐘。
- `checkIntegrity`：儲存聊天前驗證檔案完整性。
- `allowFullDataBackup`：允許使用者下載完整資料備份 ZIP。

## 儲存後端

**管理面板入口**：**管理面板 → 後端 → 儲存後端**，連線池與重試調校項在**原始 YAML** 中修改，詳見[管理面板 › 儲存後端](/zh-TW/getting-started/deployment/admin-panel#storage-backend)。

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

- `fs`：預設模式，單檔案存放在 `<dataRoot>/<handle>/`。
- `sqlite`：每位使用者獨立的 `<dataRoot>/<handle>/luker-storage.sqlite`。
- `mysql`：全部使用者共用一個 MySQL 8.0+ 資料庫，依 `handle` 隔離。
- `postgres`：全部使用者共用一個 PostgreSQL 14+ 資料庫，依 `handle` 隔離。
- `acquireTimeoutMs`、`failFast`、`retries.transient`：MySQL 與 PostgreSQL 的連線池取得逾時毫秒數、啟動探活快速失敗開關與瞬態錯誤指數退避重試次數。

切換儲存引擎前，透過**管理面板 → 後端 → 儲存後端**或命令列 `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>` 遷移既有使用者資料。桌面版支援 `fs`、`mysql` 與 `postgres`；Termux 啟用 `sqlite` 前先執行 `npm run storage:install-sqlite`。

## 效能、媒體與日誌

**管理面板入口**：**設定 → 媒體、效能與日誌**，其中縮圖、請求壓縮與最低日誌層級即時生效，單一檔案上傳上限、角色快取、前端打包與存取日誌開關需要重啟；`thumbnails.dimensions`、`thumbnails.imageVariants`、`cacheBuster`、`requestInspector` 與 `generationAckGraceMs` 在**原始 YAML** 中修改。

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

- `uploads.maxFileSizeMb`：單一檔案上傳體積上限，單位 MB，`0` 表示不限制。
- `thumbnails.imageVariants`：靜態使用者圖像的按需 WebP 協商與寬度縮放。
- `performance.memoryCacheCapacity`：填 `auto`、位元組大小如 `100mb` 或 `0` 停用。
- `performance.requestCompression`：大體積用戶端請求主體的 gzip 壓縮參數。
- `logging.minLogLevel`：`0` DEBUG、`1` INFO、`2` WARN、`3` ERROR。
- `requestInspector`：請求記錄的記憶體保留參數，見[請求檢查器](/zh-TW/operations/diagnostics/request-inspector#記錄保留)。
- `disableUpdateCheck`：跳過啟動時與前端更新檢查，亦可在**設定 → 擴充功能與外掛**中切換。
- `generationAckGraceMs`：前端未確認生成結果時的持久化寬限期，單位毫秒，最小 `1000`。

## AI 提供商預設設定

**管理面板入口**：**設定 → AI 提供商**，除 `nanogpt.useDirectApi` 需要重啟外其餘項均即時生效；`requestOverrides` 在**設定 → 原始 YAML** 中編輯並即時生效。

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

各項取值含義與 `-1`、`0` 等特殊值說明見[管理面板 › AI 提供商](/zh-TW/getting-started/deployment/admin-panel#ai-提供商)。在受支援服務商中，[API 連線](/zh-TW/core/connections)單設定檔內的獨立選項優先級高於伺服端預設值。

## 外掛與擴充設定

**管理面板入口**：`extensions.*`、`git.backend`、`enableServerPlugins` 與 `enableServerPluginsAutoUpdate` 在**設定 → 擴充功能與外掛**中修改；下方目錄路徑在**設定 → 原始 YAML** 中修改，需要重啟生效。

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

## 相關頁面

- [管理面板](/zh-TW/getting-started/deployment/admin-panel) —— 視覺化設定中心逐項參考、原始 YAML 編輯器、備份設定與儲存後端
- [驗證與安全](/zh-TW/getting-started/deployment/authentication) —— Basic Auth、多使用者帳號、密碼重設與 SSO
- [區域網路存取](/zh-TW/getting-started/deployment/lan-access) —— 讓同一網路下的裝置存取 Luker
- [遠端存取](/zh-TW/getting-started/deployment/remote-access) —— 反向代理與隧道公網接入
- [伺服端外掛](/zh-TW/getting-started/deployment/server-plugins) —— 啟用與管理後端外掛

:::
