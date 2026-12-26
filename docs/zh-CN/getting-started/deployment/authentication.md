# 鉴权与安全

::: tip 鉴权与安全的作用
通过 Basic Auth、多用户账户、自助注册、GitHub 与 Discord OAuth、反向代理 SSO、IP 与主机白名单及用户存储配额保护 Luker 实例安全。
:::

::: quick

## 方案 A：单用户快速开启 Basic Auth 密码保护 {#quick-single}

1. 打开 Luker 根目录的 `config.yaml`；桌面端 App 位于数据目录，Windows 可按 `Win + R` 输入 `%APPDATA%\Luker` 找到该文件，macOS 点击菜单栏 **Luker → 打开数据目录**。
2. 修改 `basicAuthMode` 与 `basicAuthUser` 配置段并保存：

```yaml
basicAuthMode: true
basicAuthUser:
  username: admin
  password: replace-with-a-strong-password
```

3. 重启 Luker：终端运行先按 `Ctrl + C` 再重新执行 `luker` 或 `npm start`，Docker 运行执行 `docker compose restart`，桌面端完全退出后重新启动。

## 方案 B：开启多用户账户体系与管理员登录 {#quick-multi}

1. 打开 `config.yaml`，开启 `enableUserAccounts` 并保存：

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
```

2. 在 Luker 项目根目录打开终端，Windows 按 `Win + R` 输入 `powershell` 回车后 `cd` 进入项目目录，执行以下命令为内置管理员 `default-user` 设置密码：

```bash
node recover.js default-user replace-with-a-strong-password
```

确认终端提示 `default-user` 密码已更新。
3. 重启 Luker，在浏览器访问 `http://localhost:8000`，使用 `default-user` 与刚设置的密码登录。
4. 点击**用户设置 → 管理员面板**创建其他用户；如需配置 GitHub / Discord OAuth 登录、自助注册与单用户存储配额，前往[认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)按步骤操作。

## 验证效果 {#quick-verify}

1. 打开浏览器的无痕或隐私窗口访问 Luker 地址。
2. 确认界面弹出浏览器账号密码框或 Luker 登录页，未输入正确凭据前无法加载任何聊天数据。

:::

::: full

Luker 提供了多层次的访问控制和安全机制，从简单的密码保护到 OAuth 社交登录，再到存储配额管理，满足从个人使用到团队共享的各种部署场景。

## Basic Auth 模式

最简单的访问保护方式。启用后，访问 Luker 时需要输入用户名和密码：

```yaml
basicAuthMode: true
basicAuthUser:
  username: user
  password: password
```

适用于单用户场景，例如你在服务器上部署了 Luker 并希望防止他人访问。

::: tip
Basic Auth 是 HTTP 层面的认证，浏览器会弹出原生的登录对话框。如果你需要更友好的登录界面和多用户支持，请使用多用户账户系统。
:::

## 多用户账户系统

启用多用户模式后，每个用户拥有独立的数据目录和登录凭据：

```yaml
enableUserAccounts: true
```

### 创建和管理用户

启用多用户模式后，管理员可以在前端管理面板中创建、编辑和删除用户账户。每个用户的数据（角色卡、聊天记录、预设等）存储在独立的子目录中，互不干扰。

### 默认用户

系统内置了一个名为 `default-user` 的默认用户。如果你从单用户模式切换到多用户模式，之前的数据会归属于这个默认用户。

### 密码重置

如果忘记了用户密码，可以通过命令行工具重置：

```bash
# 重置用户密码
node recover.js <用户名> <新密码>

# 例如重置 default-user 的密码
node recover.js default-user myNewPassword

# 不提供密码则清空密码
node recover.js default-user
```

::: tip
此命令需要在 Luker 项目根目录下执行，服务无需处于运行状态。
:::

### 网页端密码恢复

除了命令行工具，Luker 还支持通过网页端发起密码恢复流程。用户在登录页面点击「忘记密码」后，系统会生成一个恢复码并**打印在服务端控制台**中。管理员将恢复码告知用户，用户即可在网页上完成密码重置。

::: warning
恢复码仅在服务端控制台输出，请确保只有受信任的管理员能够查看控制台日志。
:::

### 隐蔽登录模式

```yaml
enableDiscreetLogin: true
```

启用后，登录页不再列出已有账户，用户手动输入账号与密码，账户名不会暴露给访客。

## 自助注册

登录页面可以选择性地展示「创建账户」表单，让访客无需管理员介入即可自行注册账户。该功能**默认关闭**，可在管理面板「认证与限额 → 账户注册」中切换开关。

通过自助注册创建的新账户：

- 默认为非管理员角色
- 创建后立即可用（无需邮箱验证或审核流程）
- 继承管理面板中设定的默认存储配额

只有在启用该功能后，登录页面才会出现「没有账户？创建一个」入口；功能关闭时，直接调用注册接口同样会被拒绝。

::: warning
自助注册适用于可信网络或邀请制部署。若 Luker 暴露在公网，建议改用 OAuth 或由管理员手动创建账户，以便核验新用户身份。
:::

## GitHub OAuth 登录

Luker 支持通过 GitHub 账号登录。用户点击登录后会被重定向到 GitHub 授权页面，授权完成后自动创建或关联本地用户账户。

配置方式：在管理面板（Admin Panel）中配置 GitHub OAuth App 凭据，包括 `clientId` 和 `clientSecret`。OAuth 相关设置通过 `node-persist` 持久化存储在 `data/_storage` 目录中，而非 `config.yaml`。

你需要先在 GitHub 上创建一个 OAuth App，将回调地址设置为 `https://your-domain/api/users/oauth/callback/github`。

通过 OAuth 创建的账户没有本地密码，密码登录方式对这类账户关闭，它们始终通过提供方登录。如果用户（或管理员通过修改密码流程）之后设置了本地密码，两种凭据均可使用：密码登录会被接受，OAuth 登录也继续有效。

## Discord OAuth 登录

Luker 同样支持 Discord OAuth 登录，并提供更细粒度的访问控制——可以校验用户是否为指定 Discord 服务器的成员，以及是否拥有特定身份组（Role）。

同样在管理面板中配置 Discord OAuth 凭据（`clientId`、`clientSecret`），并可设置 `allowedGuildIds` 和 `requiredRoleIds` 来限制访问权限。回调地址为 `https://your-domain/api/users/oauth/callback/discord`。

这对于社区共享的 Luker 实例特别有用——只有你 Discord 服务器中的特定成员才能登录使用。

::: tip
如果不需要 OAuth 登录，无需在管理面板中启用 OAuth。Luker 仍然支持上述的 Basic Auth 和多用户账户认证方式。
:::

## SSO 单点登录

启用多用户账户后，Luker 可以自动登录由反向代理完成认证的用户：

```yaml
sso:
  autheliaAuth: true
  authentikAuth: false
  trustedProxies:
    - 127.0.0.1
    - ::1
```

- Authelia 通过 `Remote-User` 请求头传入用户名。
- Authentik 通过 `X-Authentik-Username` 请求头传入用户名。

请求头的值必须与已有且已启用账户的 handle 一致，Luker 不会通过 SSO 创建账户。`sso.trustedProxies` 列出允许传入用户身份的代理地址，来自其他地址的请求会忽略该请求头。设为 `['*']` 会信任所有客户端，仅在代理是唯一入口时使用。

## 存储配额管理

在多用户部署中，管理员可以为每个用户设置存储空间配额，防止个别用户占用过多磁盘空间：

- **配额上限** —— 用户可使用的最大存储空间

当用户的存储使用量超过配额时，相关的文件上传和保存操作会被拒绝，直到用户清理数据或管理员调整配额。

管理员可以在前端管理面板中为每个用户单独设置配额。

## 白名单

Luker 默认启用 IP 白名单模式，且 `listen` 默认为 `false`（仅监听本机回环地址），局域网无法直接访问。如需局域网访问，需要同时做两件事：

1. **开启监听** —— 将 `listen` 设为 `true`，使 Luker 监听所有网络接口：

```yaml
listen: true
```

2. **配置白名单** —— 将对应 IP 加入 `whitelist` 列表，或关闭 `whitelistMode`：

```yaml
whitelistMode: true
whitelist:
- ::1
- 127.0.0.1
- 192.168.1.0/24  # 你的局域网网段
```

此外，Luker 还支持主机白名单（`hostWhitelist`），可以限制允许访问的主机地址，并支持自动扫描局域网主机。

## 安全最佳实践

如果你需要将 Luker 暴露到公网，请务必做好以下安全防护：

1. **使用反向代理 + HTTPS** —— 通过 Nginx、Caddy 等反向代理提供 HTTPS 加密，防止数据在传输过程中被窃听
2. **启用登录机制** —— 开启 Basic Auth 或多用户账户系统，防止未授权访问
3. **配置白名单** —— 如果只需要特定 IP 访问，保持白名单模式开启
4. **保护配置文件** —— `config.yaml` 中包含 OAuth 密钥等敏感信息，请勿提交到公开仓库
5. **定期更新** —— 及时更新 Luker 以获取最新的安全修复

::: warning
不要在没有任何认证机制的情况下将 Luker 暴露到公网。即使是内网部署，也建议至少启用 Basic Auth 保护。
:::

## 相关页面

- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 完整的配置项说明
- [认证与配额](/zh-CN/getting-started/deployment/auth-and-quota) —— GitHub / Discord OAuth 登录、自助注册与用户存储配额配置指南

:::
