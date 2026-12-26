# 基礎設定

::: tip 基礎設定的作用
透過根目錄的 `config.yaml` 統一設定監聽連接埠、登入驗證、白名單、出站代理、自動備份、儲存後端與伺服端外掛路徑。
:::

::: quick

## 第一步：依使用情境判斷是否需要修改 `config.yaml` {#quick-scenarios}

對照下方情境決定是否需要編輯設定檔：

| 使用情境 | 是否需要改 `config.yaml` | 對應操作 |
| --- | --- | --- |
| **僅在本機個人使用** | 不需要 | 保持預設設定直接啟動，無需改動任何檔案。 |
| **同一 Wi-Fi 下手機或平板存取** | 需要 | 套用下方**情境 A**，開啟 `listen: true` 與區域網路白名單。 |
| **公網伺服器或 VPS 部署** | 需要 | 套用下方**情境 B**，開啟 `listen: true`、關閉 IP 白名單、啟用登入驗證與主機名稱白名單，並在前方設定 HTTPS 反向代理。 |
| **透過本機代理轉發模型 API 請求** | 需要 | 套用下方**情境 C**，設定 `requestProxy`。 |
| **資料量較大，需要切換 SQLite / MySQL / PostgreSQL** | 無需手改 YAML | 開啟**使用者設定 → 管理面板 → 儲存後端**一鍵遷移。 |

## 第二步：找到並開啟 `config.yaml` {#quick-locate}

Luker 首次啟動後會自動建立 `config.yaml`，使用記事本或 VS Code 開啟對應路徑的檔案：

- **npm 或 Git 安裝**：Luker 專案根目錄下的 `config.yaml`
- **Windows 桌面端 App**：按 `Win + R`，輸入 `%APPDATA%\Luker` 並按 Enter，開啟目錄中的 `config.yaml`
- **macOS 桌面端 App**：點擊頂部選單列 **Luker → 開啟資料目錄**，開啟目錄中的 `config.yaml`
- **Linux 桌面端 App**：`~/.config/Luker/config.yaml`
- **Docker 部署**：主機掛載到 `/home/node/app/config/config.yaml` 的 `config.yaml` 檔案

## 第三步：在既有 `config.yaml` 中定位並更新對應欄位 {#quick-edit}

在已開啟的 `config.yaml` 中搜尋下方對應的鍵名並修改其值，僅在原檔缺少某一項時追加，切勿用下方片段直接覆蓋整份檔案或刪去原有其他設定項；保持 YAML 的 2 空格縮排後儲存。

### 情境 A：區域網路手機或平板存取 {#quick-lan}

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

### 情境 B：公網伺服器與 VPS 部署 {#quick-vps}

啟用多使用者帳戶 `enableUserAccounts: true` 或單使用者 `basicAuthMode: true`，並在連接埠 `8000` 前方接入 HTTPS 反向代理，設定方式見[遠端存取](/zh-TW/getting-started/deployment/remote-access)：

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

在 Luker 根目錄開啟終端機為預設管理員 `default-user` 設定密碼後再重新啟動：

```bash
node recover.js default-user replace-with-a-strong-password
```

### 情境 C：透過本機代理轉發模型 API 請求 {#quick-proxy}

```yaml
requestProxy:
  enabled: true
  url: http://127.0.0.1:7890
  bypass:
    - localhost
    - 127.0.0.1
```

## 第四步：重新啟動 Luker 並驗證 {#quick-verify}

修改儲存後重新啟動服務使設定生效：
- **桌面端 App**：完全結束應用後重新開啟，Windows 請右鍵系統匣圖示選擇結束，macOS 按 `Cmd + Q` 結束。
- **終端機執行**：在終端機按 `Ctrl + C` 停止處理程序，再執行 `luker` 或 `npm start` 重新啟動。
- **Docker 部署**：在 compose 目錄執行 `docker compose restart`。

檢查啟動日誌並開啟對應存取位址，確認監聽位址、登入校驗與儲存後端均符合預期且無告警。

:::

::: full

Luker 的設定檔為專案根目錄下的 `config.yaml`。首次啟動若缺少該檔案，Luker 自動從 `default/config.yaml` 複製預設設定。

## 核心設定項

### 資料目錄

```yaml
dataRoot: ./data
```

所有使用者資料（角色卡、聊天記錄、預設、世界書等）的根目錄。多使用者模式下，每個使用者的資料儲存在 `<dataRoot>/<使用者名稱>/` 子目錄中。

### 連接埠設定

```yaml
port: 8000
```

服務監聽連接埠。如需從區域網路存取，還需將 `listen` 設為 `true`：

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

啟用 HTTPS 時，將 `enabled` 設為 `true` 並提供憑證和私鑰路徑。如果私鑰有密碼，填入 `keyPassphrase`。

### 代理設定

SillyTavern 支援透過 HTTP、HTTPS 或 SOCKS 代理轉發出站請求（如 API 呼叫），Luker 繼承了這一功能：

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

- `url`：代理伺服器地址，支援 `http://`、`https://`、`socks://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://` 和 `pac+*://` 協定
- `bypass`：不經過代理的地址列表

### CORS 代理

```yaml
enableCorsProxy: false
```

啟用後，Luker 會提供一個 CORS 代理端點，用於前端跨域請求轉發。

## 認證與多使用者

### 基礎認證

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

啟用後，存取 Luker 需要輸入使用者名稱和密碼。適用於單一使用者場景。

### 多使用者模式

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`：啟用多使用者帳號系統，每個使用者擁有獨立的資料目錄
- `enableDiscreetLogin`：登入頁不列出帳號，使用者手動輸入帳號
- `perUserBasicAuth`：為每個使用者啟用獨立的 HTTP Basic 認證

多使用者模式下還提供登入頁自助註冊、GitHub OAuth 與 Discord OAuth，設定入口在管理面板的「認證與限額」，詳見[認證與安全](/zh-TW/getting-started/deployment/authentication)。

### 密碼重設

如果你忘記了使用者密碼，可以透過命令列工具重設：

```bash
# 重設使用者密碼
node recover.js <使用者名稱> <新密碼>

# 例如重設 default-user 的密碼
node recover.js default-user myNewPassword

# 不提供密碼則清空密碼
node recover.js default-user
```

::: tip
此命令需要在 Luker 專案根目錄下執行，且服務無需處於執行狀態。
:::

### SSO 單點登入

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
```

Luker 支援透過 Authelia 或 Authentik 等反向代理認證方案實現單點登入。詳細設定請參閱[認證與安全](/zh-TW/getting-started/deployment/authentication)。

### 主機白名單

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

限制允許存取的主機地址。啟用 `scan` 後會記錄來自不在白名單中的不受信任主機的請求警告，但不會阻止它們（除非同時將 `enabled` 設定為 `true`）。

## 安全設定

### IP 白名單

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

預設啟用白名單模式，僅允許本機存取。如需區域網路存取，將對應 IP 加入 `whitelist` 列表，或關閉 `whitelistMode`。

::: warning 關閉白名單可能導致行程結束
設定 `whitelistMode: false` 後，Luker 要求至少存在另一種保護機制，否則啟動時會判定為不安全設定並直接終止行程（Docker 下表現為容器反覆重新啟動）。安全暴露服務時，請至少滿足以下任一條件：

- 啟用 `basicAuthMode` 並設定 `basicAuthUser` —— 詳見 [認證](/zh-TW/getting-started/deployment/authentication)
- 啟用多使用者模式（`enableUserAccounts: true`），**並且**透過 `node recover.js default-user <密碼>` 為所有 admin 使用者設定密碼 —— 詳見 [認證 › 密碼重設](/zh-TW/getting-started/deployment/authentication#密碼重設)。兩步缺一不可：只啟用多使用者但 admin 沒密碼仍會被攔下，只設密碼但沒啟用多使用者同樣會被攔下。
- 設定 `securityOverride: true`，僅用於除錯，**嚴禁**用於公網部署
:::

### 工作階段與 CSRF

```yaml
sessionTimeout: -1
disableCsrfProtection: false
securityOverride: false
```

- `sessionTimeout`：工作階段逾時時間（秒），`-1` 表示不逾時
- `disableCsrfProtection`：停用 CSRF 保護（不建議）
- `securityOverride`：安全覆寫開關（僅用於除錯）

### 同步私有位址 {#sync-private-addresses}

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

多使用者安裝預設禁止非管理員帳號向私有、環回或鏈路本地目標發起區域網路及 S3 同步連線。管理員與未啟用使用者帳號的單使用者模式不受限制。

設定 `allowPrivateAddressesForUsers: true` 後，允許這些使用者透過同步存取私有目標。僅對需要存取伺服端私有網路的使用者啟用。區域網路監聽由其他設定控制，存取控制仍需防火牆、白名單或驗證。

參閱[同步概覽](/zh-TW/operations/sync/)、[區域網路配對](/zh-TW/operations/sync/lan-sync)與 [S3 設定](/zh-TW/operations/sync/s3-sync)。

## 備份與儲存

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

- `checkIntegrity`：啟用聊天檔案完整性校驗，防止並行寫入衝突
- `throttleInterval`：備份節流間隔（毫秒），避免頻繁備份
- `maxTotalBackups`：聊天備份最大數量，`-1` 表示不限制

## 儲存後端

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

Luker 支援多種使用者資料持久化後端，由 `mode` 選擇；只有對應的子區塊會被讀取。

- `fs`（預設）：每筆聊天/預設/世界書等均為 `<dataRoot>/<handle>/` 下的一個檔案。最適合單使用者安裝，也是最方便手動檢視的後端。
- `sqlite`：每位使用者一個獨立的 `luker-storage.sqlite` 檔案，位於 `<dataRoot>/<handle>/`。適合希望使用單檔案交易式儲存、又不想額外運行資料庫服務的安裝。
- `mysql`：所有使用者共用一個 MySQL 8.0+ 資料庫，以 `handle` 欄位區分。適合已經執行 MySQL 的多使用者部署。
- `postgres`：所有使用者共用一個 PostgreSQL 14+ 資料庫，結構與 MySQL 相同，使用 PostgreSQL。

切換後端前需先執行遷移工具。在管理面板的「儲存後端」分頁選擇目標後端，Luker 會遷移全部使用者資料，完成後切換儲存引擎並把 `mode` 寫入 `config.yaml`。遷移期間資料唯讀；某個使用者遷移失敗時，其快照保留在 `<dataRoot>/_storage-migrations/`，重新執行即可接續遷移。

命令列腳本支援任意來源與目標組合，需依引擎提供連線字串，例如 `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>`。

桌面版僅支援 `fs`、`mysql`、`postgres` 後端。

在 Termux 中使用 `sqlite` 後端前，先執行 `npm run storage:install-sqlite`。

## 其他設定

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

- `logging`：日誌設定，`minLogLevel` 控制最低日誌等級
- `rateLimiting`：速率限制，`preferRealIpHeader` 在反向代理後使用真實 IP
- `thumbnails`：縮圖產生設定
- `requestInspector`：請求記錄的記憶體保留，見[請求檢查器](/zh-TW/operations/diagnostics/request-inspector#記錄保留)
- `disableUpdateCheck`：跳過啟動時與前端的更新檢查，適用於版本由 Nix 或系統套件管理器等外部管道管理的安裝
- `generationAckGraceMs`：前端未確認生成結果時的持久化寬限期，單位為毫秒，最小 1000

## 外掛與擴充路徑

```yaml
serverPluginsPath: ./plugins
globalExtensionsPath: ./public/scripts/extensions/third-party
```

- `serverPluginsPath`：伺服器端外掛目錄
- `globalExtensionsPath`：全域前端擴充目錄（第三方擴充安裝位置）

:::
