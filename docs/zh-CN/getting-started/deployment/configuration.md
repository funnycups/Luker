# 基础配置

::: tip 基础配置的作用
通过根目录的 `config.yaml` 统一配置监听端口、登录认证、白名单、出站代理、自动备份、存储后端与服务端插件路径。
:::

::: quick

## 第一步：按使用场景判断是否需要修改 `config.yaml` {#quick-scenarios}

对照下方场景决定是否需要编辑配置文件：

| 使用场景 | 是否需要改 `config.yaml` | 对应操作 |
| --- | --- | --- |
| **仅在本机个人使用** | 不需要 | 保持默认配置直接启动，无需改动任何文件。 |
| **同一 Wi-Fi 下手机或平板访问** | 需要 | 套用下方**场景 A**，开启 `listen: true` 与局域网白名单。 |
| **公网服务器或 VPS 部署** | 需要 | 套用下方**场景 B**，开启 `listen: true`、关闭 IP 白名单、启用登录认证与主机名白名单，并在前方配置 HTTPS 反向代理。 |
| **通过本地代理转发模型 API 请求** | 需要 | 套用下方**场景 C**，配置 `requestProxy`。 |
| **数据量较大，需要切换 SQLite / MySQL / PostgreSQL** | 无需手改 YAML | 打开**用户设置 → 管理员面板 → 存储后端**一键迁移。 |

## 第二步：找到并打开 `config.yaml` {#quick-locate}

Luker 首次启动后会自动生成 `config.yaml`，使用记事本或 VS Code 打开对应路径的文件：

- **npm 或 Git 安装**：Luker 项目根目录下的 `config.yaml`
- **Windows 桌面端 App**：按 `Win + R`，输入 `%APPDATA%\Luker` 并回车，打开目录中的 `config.yaml`
- **macOS 桌面端 App**：点击顶部菜单栏 **Luker → 打开数据目录**，打开目录中的 `config.yaml`
- **Linux 桌面端 App**：`~/.config/Luker/config.yaml`
- **Docker 部署**：宿主机挂载到 `/home/node/app/config/config.yaml` 的 `config.yaml` 文件

## 第三步：在现有 `config.yaml` 中定位并更新对应字段 {#quick-edit}

在已打开的 `config.yaml` 中搜索下方对应的键名并修改其值，仅在原文件缺少某一项时追加，切勿用下方片段直接覆盖整份文件或删去原有其他配置项；保持 YAML 的 2 空格缩进后保存。

### 场景 A：局域网手机或平板访问 {#quick-lan}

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

### 场景 B：公网服务器与 VPS 部署 {#quick-vps}

启用多用户账户 `enableUserAccounts: true` 或单用户 `basicAuthMode: true`，并在端口 `8000` 前方接入 HTTPS 反向代理，配置方式见[远程访问](/zh-CN/getting-started/deployment/remote-access)：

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

在 Luker 根目录打开终端为默认管理员 `default-user` 设置密码后再重启：

```bash
node recover.js default-user replace-with-a-strong-password
```

### 场景 C：通过本地代理转发模型 API 请求 {#quick-proxy}

```yaml
requestProxy:
  enabled: true
  url: http://127.0.0.1:7890
  bypass:
    - localhost
    - 127.0.0.1
```

## 第四步：重启 Luker 并验证 {#quick-verify}

修改保存后重启服务使配置生效：
- **桌面端 App**：完全退出应用后重新打开，Windows 请右键系统托盘图标选择退出，macOS 按 `Cmd + Q` 退出。
- **终端运行**：在终端按 `Ctrl + C` 停止进程，再执行 `luker` 或 `npm start` 重新启动。
- **Docker 部署**：在 compose 目录执行 `docker compose restart`。

检查启动日志并打开对应访问地址，确认监听地址、登录校验与存储后端均符合预期且无告警。

:::

::: full

Luker 的配置文件为项目根目录下的 `config.yaml`。首次启动若缺少该文件，Luker 自动从 `default/config.yaml` 复制默认配置。

## 核心配置项

### 数据目录

```yaml
dataRoot: ./data
```

所有用户数据（角色卡、聊天记录、预设、世界书等）的根目录。多用户模式下，每个用户的数据存储在 `<dataRoot>/<用户名>/` 子目录中。

### 端口设置

```yaml
port: 8000
```

服务监听端口。如需从局域网访问，还需将 `listen` 设为 `true`：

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

启用 HTTPS 时，将 `enabled` 设为 `true` 并提供证书和私钥路径。如果私钥有密码，填入 `keyPassphrase`。

### 代理设置

SillyTavern 支持通过 HTTP、HTTPS 或 SOCKS 代理转发出站请求（如 API 调用），Luker 继承了这一功能：

```yaml
requestProxy:
  enabled: false
  url: socks5://username:password@example.com:1080
  bypass:
    - localhost
    - 127.0.0.1
```

- `url`：代理服务器地址，支持 `http://`、`https://`、`socks://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://` 和 `pac+*://` 协议
- `bypass`：不经过代理的地址列表

### CORS 代理

```yaml
enableCorsProxy: false
```

启用后，Luker 会提供一个 CORS 代理端点，用于前端跨域请求转发。

## 认证与多用户

### 基础认证

```yaml
basicAuthMode: false
basicAuthUser:
  username: user
  password: password
```

启用后，访问 Luker 需要输入用户名和密码。适用于单用户场景。

### 多用户模式

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
perUserBasicAuth: false
```

- `enableUserAccounts`：启用多用户账户系统，每个用户拥有独立的数据目录
- `enableDiscreetLogin`：登录页不列出账户，用户手动输入账号
- `perUserBasicAuth`：为每个用户启用独立的 HTTP Basic 认证

多用户模式下还提供登录页自助注册、GitHub OAuth 与 Discord OAuth，配置入口在管理面板的「认证与限额」，详见[认证与安全](/zh-CN/getting-started/deployment/authentication)。

### 密码重置

如果你忘记了用户密码，可以通过命令行工具重置：

```bash
# 重置用户密码
node recover.js <用户名> <新密码>

# 例如重置 default-user 的密码
node recover.js default-user myNewPassword

# 不提供密码则清空密码
node recover.js default-user
```

::: tip
此命令需要在 Luker 项目根目录下执行，且服务无需处于运行状态。
:::

### SSO 单点登录

```yaml
sso:
  autheliaAuth: false
  authentikAuth: false
```

Luker 支持通过 Authelia 或 Authentik 等反向代理认证方案实现单点登录。详细配置请参阅[认证与安全](/zh-CN/getting-started/deployment/authentication)。

### 主机白名单

```yaml
hostWhitelist:
  enabled: false
  scan: true
  hosts: []
```

限制允许访问的主机地址。启用 `scan` 后会记录来自不在白名单中的不受信任主机的请求警告，但不会阻止它们（除非同时将 `enabled` 设置为 `true`）。

## 安全设置

### IP 白名单

```yaml
whitelistMode: true
enableForwardedWhitelist: true
whitelist:
  - ::1
  - 127.0.0.1
whitelistDockerHosts: true
```

默认启用白名单模式，仅允许本机访问。如需局域网访问，将对应 IP 加入 `whitelist` 列表，或关闭 `whitelistMode`。

::: warning 关闭白名单可能导致进程退出
设置 `whitelistMode: false` 后，Luker 要求至少存在另一种保护机制，否则启动时会判定为不安全配置并直接终止进程（Docker 下表现为容器反复重启）。安全暴露服务时，请至少满足以下任一条件：

- 启用 `basicAuthMode` 并配置 `basicAuthUser` —— 详见 [鉴权](/zh-CN/getting-started/deployment/authentication)
- 启用多用户模式（`enableUserAccounts: true`），**并且**通过 `node recover.js default-user <密码>` 给所有 admin 用户设置密码 —— 详见 [鉴权 › 密码重置](/zh-CN/getting-started/deployment/authentication#密码重置)。两步缺一不可：只开多用户但 admin 没密码仍会被拦下，只设密码但没开多用户同样会被拦下。
- 设置 `securityOverride: true`，仅用于调试，**严禁**用于公网部署
:::

### 会话与 CSRF

```yaml
sessionTimeout: -1
disableCsrfProtection: false
securityOverride: false
```

- `sessionTimeout`：会话超时时间（秒），`-1` 表示不超时
- `disableCsrfProtection`：禁用 CSRF 保护（不推荐）
- `securityOverride`：安全覆盖开关（仅用于调试）

### 同步私有地址 {#sync-private-addresses}

```yaml
sync:
  allowPrivateAddressesForUsers: false
```

多用户安装默认禁止非管理员帐户向私有、环回或链路本地目标发起局域网及 S3 同步连接。管理员与未启用用户帐户的单用户模式不受限制。

设置 `allowPrivateAddressesForUsers: true` 后，允许这些用户通过同步访问私有目标。仅对需要访问服务端私有网络的用户启用。局域网监听由其他设置控制，访问控制仍需防火墙、白名单或认证。

参阅[同步概览](/zh-CN/operations/sync/)、[局域网配对](/zh-CN/operations/sync/lan-sync)与 [S3 配置](/zh-CN/operations/sync/s3-sync)。

## 备份与存储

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

- `checkIntegrity`：启用聊天文件完整性校验，防止并发写入冲突
- `throttleInterval`：备份节流间隔（毫秒），避免频繁备份
- `maxTotalBackups`：聊天备份最大数量，`-1` 表示不限制

## 存储后端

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

Luker 支持多种用户数据持久化后端，由 `mode` 选择；只有匹配的子块会被读取。

- `fs`（默认）：每条聊天/预设/世界书等均为 `<dataRoot>/<handle>/` 下的一个文件。最适合单用户安装，也是最方便手动查看的后端。
- `sqlite`：每个用户一个独立的 `luker-storage.sqlite` 文件，位于 `<dataRoot>/<handle>/`。适合希望使用单文件事务存储、又不想运行独立数据库服务的安装。
- `mysql`：所有用户共享一个 MySQL 8.0+ 数据库。适合已经运行 MySQL 的多用户部署。
- `postgres`：所有用户共享一个 PostgreSQL 14+ 数据库，结构与 MySQL 相同，使用 PostgreSQL。

切换后端前需先运行迁移工具。在管理面板的「存储后端」标签页选择目标后端，Luker 会迁移全部用户数据，完成后切换存储引擎并把 `mode` 写入 `config.yaml`。迁移期间数据只读；某个用户迁移失败时，其快照保留在 `<dataRoot>/_storage-migrations/`，重新执行即可接着迁移。

命令行脚本支持任意来源与目标组合，需按引擎提供连接串，例如 `node scripts/storage-migrate.js --from fs --to mysql --mysql-url <url>`。

桌面版仅支持 `fs`、`mysql`、`postgres` 后端。

在 Termux 中使用 `sqlite` 后端前，先运行 `npm run storage:install-sqlite`。

## 其他配置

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

- `logging`：日志配置，`minLogLevel` 控制最低日志级别
- `rateLimiting`：速率限制，`preferRealIpHeader` 在反向代理后使用真实 IP
- `thumbnails`：缩略图生成配置
- `requestInspector`：请求记录的内存保留，见[请求检查器](/zh-CN/operations/diagnostics/request-inspector#记录保留)
- `disableUpdateCheck`：跳过启动时与前端的更新检查，适用于版本由 Nix 或系统包管理器等外部渠道管理的安装
- `generationAckGraceMs`：前端未确认生成结果时的持久化宽限期，单位为毫秒，最小 1000

## 插件与扩展路径

```yaml
serverPluginsPath: ./plugins
globalExtensionsPath: ./public/scripts/extensions/third-party
```

- `serverPluginsPath`：服务端插件目录
- `globalExtensionsPath`：全局前端扩展目录（第三方扩展安装位置）

:::
