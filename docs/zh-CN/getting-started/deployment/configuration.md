# 基础配置

::: tip 基础配置的作用
通过[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)的可视化配置页、内置**原始 YAML** 编辑器或磁盘上的 `config.yaml`，管理网络访问、登录保护、出站代理、自动备份、存储后端与服务端默认参数。
:::

::: quick

## 第一步：确认是否需要修改配置 {#quick-scenarios}

仅在当前本机个人使用时无需修改配置，直接启动即可。

需要调整网络访问、出站代理或登录保护时，打开**用户设置 → 管理员面板 → 后端 → 配置**进行可视化修改，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel)。

![可视化配置中心总览，展示搜索栏、原始 YAML 入口与配置分类卡片](/images/admin-panel/02-config-center-hub.png)

## 第二步：按需调整常用配置 {#quick-edit}

### 允许同一局域网下的手机或平板访问 {#quick-lan}

1. 在**配置**中打开**网络与代理**，开启**监听外部网络接口**并点击**保存**。
2. 返回**配置**并打开**安全与访问**，在**允许的 IP 规则**中粘贴 `192.168.0.0/16` 或 `10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16`，点击**添加**后再点击**保存**。

宿主机局域网 IP 查询与 Docker 端口映射见[局域网访问](/zh-CN/getting-started/deployment/lan-access)。

### 通过本地代理转发 AI 接口请求 {#quick-proxy}

1. 在**配置**中打开**网络与代理**，开启**启用出站代理**。
2. 在**代理地址**中填写本地代理地址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:1080`，点击**保存**。

### 启用登录密码保护 {#quick-auth}

1. 在**配置**中打开**安全与访问**，开启**启用 HTTP Basic Auth**。
2. 填写 **Basic Auth 用户名**与 **Basic Auth 密码**，点击**保存**。

配置多用户账户或 HTTPS 公网访问，参阅[鉴权与安全](/zh-CN/getting-started/deployment/authentication)与[远程访问](/zh-CN/getting-started/deployment/remote-access)。

## 第三步：重启服务并验证 {#quick-verify}

上述网络与认证选项均标注**需要重启**，保存后重启 Luker 即可生效：

- **桌面端 App**：完全退出应用后重新启动，Windows 右键托盘图标选择退出，macOS 按 `Cmd + Q` 退出。
- **终端运行**：按 `Ctrl + C` 停止服务，再重新执行 `luker` 或 `npm start`。
- **Docker 部署**：执行 `docker compose restart`。

重新打开 Luker，进入**配置**确认顶部待重启提示条已消失。

::: tip 无法通过浏览器访问时手动编辑
使用文本编辑器直接修改磁盘上的 `config.yaml`：
- **npm 或 Git 安装**：Luker 项目目录或全局 CLI 数据目录下的 `config.yaml`
- **Windows 桌面端**：`%APPDATA%\Luker\config.yaml`
- **macOS 桌面端**：`~/Library/Application Support/Luker/config.yaml`
- **Linux 桌面端**：`~/.config/Luker/config.yaml`
- **Docker**：宿主机挂载到 `/home/node/app/config/config.yaml` 的文件
:::

:::

::: full

Luker 的服务端配置文件为 `config.yaml`，首次启动若缺少该文件则自动从 `default/config.yaml` 复制默认配置。

## 编辑方式与文件路径

### 在管理员面板中编辑

服务运行时通过**用户设置 → 管理员面板 → 后端**修改配置：

- [可视化配置中心](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)：**配置**页按分类组织常用项并提供跨分类搜索，支持无损保留注释写回、启动安全校验、即时热加载与待重启追踪。
- [原始 YAML 编辑器](/zh-CN/getting-started/deployment/admin-panel#raw-yaml)：**配置 → 原始 YAML** 提供完整代码编辑器与语法、安全校验，用于编辑高级键。
- [备份设置](/zh-CN/getting-started/deployment/admin-panel#backup-settings)与[存储后端](/zh-CN/getting-started/deployment/admin-panel#storage-backend)：专项管理自动备份保留策略、立即清理旧备份与数据库存储迁移。

### 磁盘 `config.yaml` 路径速查

无界面预配置、容器挂载或启动失败排查时可直接编辑磁盘文件：

| 安装方式 | 默认 `config.yaml` 路径 |
| --- | --- |
| **Git Clone** | `<luker-repo>/config.yaml` |
| **npm 全局命令 `luker`** | macOS：`~/Library/Application Support/Luker/config.yaml`<br>Windows：`%LOCALAPPDATA%\Luker\Data\config.yaml`<br>Linux：`~/.local/share/Luker/config.yaml` |
| **桌面端 App** | macOS：`~/Library/Application Support/Luker/config.yaml`<br>Windows：`%APPDATA%\Luker\config.yaml`<br>Linux：`~/.config/Luker/config.yaml` |
| **Docker** | 宿主机挂载到 `/home/node/app/config/config.yaml` 的文件 |

## 环境变量与启动参数覆盖

所有 `config.yaml` 键均可在不改文件的前提下通过外部参数覆盖，优先级由高到低为：

1. **命令行启动参数**
2. **`LUKER_*` 环境变量**
3. **`SILLYTAVERN_*` 环境变量**
4. **磁盘 `config.yaml`**

点分键将点号替换为下划线并转全大写；驼峰词边界同时支持紧凑拼写与下划线分词，以 `disableUpdateCheck` 为例，按优先级依次识别 `LUKER_DISABLEUPDATECHECK`、`LUKER_DISABLE_UPDATE_CHECK`、`SILLYTAVERN_DISABLEUPDATECHECK` 与 `SILLYTAVERN_DISABLE_UPDATE_CHECK`；`requestProxy.enabled` 对应 `LUKER_REQUESTPROXY_ENABLED` 或 `LUKER_REQUEST_PROXY_ENABLED`。数组类型传入 JSON 数组，例如 `LUKER_WHITELIST='["::1","127.0.0.1","192.168.0.0/16"]'`。

常用命令行启动参数：

| 启动参数 | 对应配置键 | 示例 |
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

生效中的环境变量与启动参数覆盖会在[管理员面板](/zh-CN/getting-started/deployment/admin-panel#live-vs-restart)对应字段下方明确提示。

## 核心服务与网络配置

### 数据目录

**管理员面板入口**：**配置 → 原始 YAML**，修改后需要重启。

```yaml
dataRoot: ./data
```

所有用户数据如角色卡、聊天记录、预设、世界书与备份的根目录。多用户模式下，每位用户的数据存放在 `<dataRoot>/<handle>/` 子目录中。

### 端口、监听与协议

**管理员面板入口**：**配置 → 网络与代理 → 服务监听**，修改后需要重启。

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

`listen: true` 允许本机以外的设备连接。`protocol.ipv4` 与 `protocol.ipv6` 至少保留一项为 `true` 或 `auto`。

### 底层 HTTP 与 DNS 选项

**管理员面板入口**：**配置 → 原始 YAML**，修改后需要重启。

```yaml
dnsPreferIPv6: false
heartbeatInterval: 0
enableKeepAlive: false
```

- `dnsPreferIPv6`：DNS 解析优先选用 IPv6 结果。
- `heartbeatInterval`：写入 Docker 健康检查心跳文件的间隔秒数，`0` 为关闭。
- `enableKeepAlive`：全局开启 HTTP/HTTPS Keep-Alive。

### 启动时自动打开浏览器

**管理员面板入口**：**配置 → 网络与代理 → 浏览器启动**，修改后需要重启。

```yaml
browserLaunch:
  enabled: true
  browser: default
  hostname: auto
  port: -1
  avoidLocalhost: false
```

`browser` 可选 `default`、`chrome`、`firefox` 或 `edge`；`port: -1` 沿用服务端监听端口。

### SSL/TLS

**管理员面板入口**：**配置 → 原始 YAML**，修改后需要重启。

```yaml
ssl:
  enabled: false
  certPath: "./certs/cert.pem"
  keyPath: "./certs/privkey.pem"
  keyPassphrase: ""
```

由 Luker 直接提供 HTTPS 服务。私钥口令建议改由 `LUKER_SSL_KEYPASSPHRASE` 或 `SILLYTAVERN_SSL_KEYPASSPHRASE` 环境变量注入。

### 出站代理

**管理员面板入口**：**配置 → 网络与代理 → 出站代理**，修改后需要重启。

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

`url` 支持 `http://`、`https://`、`socks://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://` 与 `pac+*://` 协议。

### 转发 IP 请求头

**管理员面板入口**：**配置 → 网络与代理 → 转发 IP 请求头**，保存后即时生效。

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

控制 Luker 在白名单校验、限流与访问日志中信任哪些反向代理转发的客户端 IP 请求头。经由 Cloudflare Tunnel 访问时开启 `cfConnectingIp`；反向代理位于独立主机或容器网段时，将代理地址加入 `trustedProxies`。

### CORS 与 CORS 代理

**管理员面板入口**：**配置 → 原始 YAML**，修改后需要重启。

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

`enableCorsProxy` 开启服务端跨域转发端点，`cors` 控制全局路由响应头策略。

## 认证与多用户

### 基础认证

**管理员面板入口**：**配置 → 安全与访问 → HTTP Basic Auth**，其中 `basicAuthMode` 与 `perUserBasicAuth` 需要重启，用户名与密码保存后即时生效。

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

### 多用户模式

**管理员面板入口**：**配置 → 安全与访问 → 账户与会话**，其中 `enableUserAccounts` 需要重启，`enableDiscreetLogin` 保存后即时生效。

```yaml
enableUserAccounts: false
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`：启用独立登录账号与 `<dataRoot>/<handle>/` 隔离目录。
- `enableDiscreetLogin`：隐藏登录页账户列表，由用户手动输入账号标识。
- `perUserBasicAuth`：按每个 Luker 用户的账号标识与密码执行 HTTP Basic 认证。

自助注册、GitHub OAuth 与 Discord OAuth 在**管理员面板 → 后端 → 认证与限额**中配置，详见[认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)与[鉴权与安全](/zh-CN/getting-started/deployment/authentication)。

### 密码重置

```bash
# 重置用户密码
node recover.js <用户名> <新密码>

# 例如重置 default-user 的密码
node recover.js default-user myNewPassword

# 不提供密码则清空密码
node recover.js default-user
```

在 Luker 项目根目录执行，服务停止状态下亦可运行。

### SSO 单点登录

**管理员面板入口**：**配置 → 原始 YAML**，修改后需要重启。

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
  trustedProxies:
    - ::1
    - 127.0.0.1
```

当请求来自 `sso.trustedProxies` 时，通过 Authelia 的 `Remote-User` 或 Authentik 的 `X-Authentik-Username` 自动登录已有账号，详见[鉴权与安全](/zh-CN/getting-started/deployment/authentication#sso-单点登录)。

### 主机白名单

**管理员面板入口**：**配置 → 安全与访问 → Host 白名单**，修改后需要重启。

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

通过裸域名如 `luker.example.com` 或前导点子域通配如 `.example.com` 限制允许访问的 `Host` 请求头。

## 安全设置

### IP 白名单

**管理员面板入口**：**配置 → 安全与访问 → IP 白名单**，修改后需要重启。

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

::: warning 关闭白名单可能导致进程退出
同时开启 `listen: true` 与关闭 `whitelistMode: false` 时，Luker 要求至少存在一层登录保护，否则启动时直接终止进程；管理员面板也会在保存前拦截不安全组合：

- 启用 `basicAuthMode` 并配置 `basicAuthUser`，详见[鉴权与安全](/zh-CN/getting-started/deployment/authentication)。
- 启用 `enableUserAccounts: true` 并通过 `node recover.js default-user <密码>` 为所有管理员设置密码。
- 设置 `securityOverride: true`，仅限本机调试，严禁用于公网环境。
:::

### 会话、CSRF 与限流

**管理员面板入口**：`sessionTimeout` 在**配置 → 安全与访问 → 账户与会话**；`disableCsrfProtection`、`securityOverride` 与 `rateLimiting` 在**配置 → 原始 YAML**，均需重启生效。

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

- `sessionTimeout`：`-1` 永不过期，`0` 关闭浏览器过期，正整数为无操作过期秒数。
- `rateLimiting.preferRealIpHeader`：反向代理后设为 `true` 以按真实客户端 IP 计数；任一 `*MaxAttempts` 设为 `0` 即关闭对应限流。

### 私有出站地址防护

**管理员面板入口**：**配置 → 安全与访问 → 私有地址访问**，修改后需要重启。

```yaml
privateAddressWhitelist:
  mode: auto
  allowUnresolvedHosts: false
  allowedRanges:
    - 127.0.0.0/8
    - ::1/128
```

`mode: auto` 在开启外部监听或启用多用户账户时自动拦截未列入 `allowedRanges` 的私有出站请求。如需访问局域网或私有组网中其他机器上的推理服务，将对应网段如 `192.168.0.0/16` 或 `100.64.0.0/10` 加入 `allowedRanges`。

### 同步私有地址 {#sync-private-addresses}

**管理员面板入口**：**配置 → 安全与访问 → 私有地址访问 → 允许非管理员使用私有同步目标**，保存后即时生效。

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

放行多用户环境下的非管理员帐户向私有、环回或链路本地目标发起局域网及 S3 同步连接；管理员与单用户模式默认豁免。参阅[同步概览](/zh-CN/operations/sync/)、[局域网同步](/zh-CN/operations/sync/lan-sync)与 [S3 同步](/zh-CN/operations/sync/s3-sync)。

### 导入域名白名单与 API 密钥暴露

**管理员面板入口**：**配置 → 导入与资源**，除 `skipContentCheck` 需要重启外其余项均即时生效。

```yaml
whitelistImportDomains:
  - cdn.discordapp.com
  - files.catbox.moe
  - raw.githubusercontent.com
enableDownloadableTokenizers: true
allowKeysExposure: false
skipContentCheck: false
```

`whitelistImportDomains` 管控外部 URL 导入与重定向目标域名；管理员导入未列入白名单的链接时也可在弹窗中选择**仅本次允许**或**永久允许**。

## 备份与存储

**管理员面板入口**：**管理员面板 → 后端 → 备份设置**，保存后即时生效并提供**清理旧备份**，详见[管理员面板 › 备份设置](/zh-CN/getting-started/deployment/admin-panel#backup-settings)。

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

- `numberOfBackups`：每个聊天与设置文件保留的备份数量。
- `maxTotalBackups`：每位用户保留的聊天备份总量上限，`-1` 表示不限制。
- `throttleInterval`：每位用户两次自动聊天备份的最小间隔毫秒数，`600000` 为 10 分钟。
- `checkIntegrity`：保存聊天前校验文件完整性。
- `allowFullDataBackup`：允许用户下载完整数据备份 ZIP。

## 存储后端

**管理员面板入口**：**管理员面板 → 后端 → 存储后端**，连接池与重试调优项在**原始 YAML** 中修改，详见[管理员面板 › 存储后端](/zh-CN/getting-started/deployment/admin-panel#storage-backend)。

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

- `fs`：默认模式，单文件存放在 `<dataRoot>/<handle>/`。
- `sqlite`：每位用户独立的 `<dataRoot>/<handle>/luker-storage.sqlite`。
- `mysql`：全部用户共享一个 MySQL 8.0+ 数据库，按 `handle` 隔离。
- `postgres`：全部用户共享一个 PostgreSQL 14+ 数据库，按 `handle` 隔离。
- `acquireTimeoutMs`、`failFast`、`retries.transient`：MySQL 与 PostgreSQL 的连接池获取超时毫秒数、启动探活快速失败开关与瞬态错误指数退避重试次数。

切换存储引擎前，通过**管理员面板 → 后端 → 存储后端**或命令行 `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>` 迁移已有用户数据。桌面版支持 `fs`、`mysql` 与 `postgres`；Termux 启用 `sqlite` 前先执行 `npm run storage:install-sqlite`。

## 性能、媒体与日志

**管理员面板入口**：**配置 → 媒体、性能与日志**，其中缩略图、请求压缩与最低日志级别即时生效，单文件上传上限、角色缓存、前端打包与访问日志开关需要重启；`thumbnails.dimensions`、`thumbnails.imageVariants`、`cacheBuster`、`requestInspector` 与 `generationAckGraceMs` 在**原始 YAML** 中修改。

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

- `uploads.maxFileSizeMb`：单文件上传体积上限，单位 MB，`0` 表示不限制。
- `thumbnails.imageVariants`：静态用户图像的按需 WebP 协商与宽度缩放。
- `performance.memoryCacheCapacity`：填 `auto`、字节大小如 `100mb` 或 `0` 禁用。
- `performance.requestCompression`：大体积客户端请求体的 gzip 压缩参数。
- `logging.minLogLevel`：`0` DEBUG、`1` INFO、`2` WARN、`3` ERROR。
- `requestInspector`：请求记录的内存保留参数，见[请求检查器](/zh-CN/operations/diagnostics/request-inspector#记录保留)。
- `disableUpdateCheck`：跳过启动时与前端更新检查，亦可在**配置 → 扩展与插件**中切换。
- `generationAckGraceMs`：前端未确认生成结果时的持久化宽限期，单位毫秒，最小 `1000`。

## AI 提供商默认配置

**管理员面板入口**：**配置 → AI 提供商**，除 `nanogpt.useDirectApi` 需要重启外其余项均即时生效；`requestOverrides` 在**配置 → 原始 YAML** 中编辑并即时生效。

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

各项取值含义与 `-1`、`0` 等特殊值说明见[管理员面板 › AI 提供商](/zh-CN/getting-started/deployment/admin-panel#ai-提供商)。在受支持服务商中，[API 连接](/zh-CN/core/connections)单配置内的独立选项优先级高于服务端默认值。

## 插件与扩展设置

**管理员面板入口**：`extensions.*`、`git.backend`、`enableServerPlugins` 与 `enableServerPluginsAutoUpdate` 在**配置 → 扩展与插件**中修改；下方目录路径在**配置 → 原始 YAML** 中修改，需要重启生效。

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

## 相关页面

- [管理员面板](/zh-CN/getting-started/deployment/admin-panel) —— 可视化配置中心逐项参考、原始 YAML 编辑器、备份设置与存储后端
- [鉴权与安全](/zh-CN/getting-started/deployment/authentication) —— Basic Auth、多用户账户、密码重置与 SSO
- [局域网访问](/zh-CN/getting-started/deployment/lan-access) —— 让同一网络下的设备访问 Luker
- [远程访问](/zh-CN/getting-started/deployment/remote-access) —— 反向代理与隧道公网接入
- [服务端插件](/zh-CN/getting-started/deployment/server-plugins) —— 启用与管理后端插件

:::
