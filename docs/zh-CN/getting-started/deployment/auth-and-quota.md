# 认证与配额

::: tip 认证与配额的作用
为多用户 Luker 实例提供自助注册、GitHub 与 Discord OAuth 登录及服务器身份组校验、按用户分配的磁盘存储配额以及服务端日志管理。
:::

## 第一步：开启多用户模式并以管理员登录

1. 打开**用户设置 → 管理员面板 → 后端 → 配置 → 安全与访问 → 账户与会话**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)，开启**启用多用户账户**并点击**保存**；也可在 `config.yaml` 中设置：

```yaml
enableUserAccounts: true
```

2. 若默认管理员 `default-user` 尚未设置密码，在 Luker 根目录终端执行以下命令并重启 Luker：

```bash
node recover.js default-user replace-with-a-strong-password
```

3. 使用 `default-user` 或其他管理员账户登录，打开**用户设置 → 管理员面板 → 后端 → 认证与限额**。

## 第二步：配置登录认证

### 自助注册

在**认证与限额**中开启**账号注册**开关，登录页即显示**创建账户**表单。通过自助注册创建的账户默认为普通用户，创建后立即可用并继承默认存储配额；关闭开关后注册接口拒绝一切请求。

### GitHub OAuth 登录

1. 前往 [GitHub Developer Settings → OAuth Apps](https://github.com/settings/developers) 点击 **New OAuth App**。
2. 将 **Authorization callback URL** 填写为 `https://your-domain/api/users/oauth/callback/github`，Luker 按当前访问主机自动推导回调地址。
3. 将生成的 **Client ID** 与 **Client Secret** 粘贴到**管理员面板 → 后端 → 认证与限额**的 GitHub 配置项中，开启开关并保存。
4. 可按需切换自动创建本地账户选项；关闭后仅允许已有本地账号通过 GitHub 登录。

### Discord OAuth 登录

1. 前往 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用并进入 **OAuth2** 页面。
2. 添加回调地址 `https://your-domain/api/users/oauth/callback/discord`。
3. 将 **Client ID** 与 **Client Secret** 粘贴到**管理员面板 → 后端 → 认证与限额**的 Discord 配置项中，按需填写允许的服务器 ID 与身份组 ID 实现社区准入控制，保存生效。

开启 OAuth 同时保留用户名与密码登录方式。OAuth 密钥属于敏感凭据，请限制服务端数据目录的访问权限。

## 第三步：设置用户存储配额

1. 在**认证与限额**中填写默认单用户存储配额如 `500 MB` 或 `2 GB` 并保存，新创建账户自动继承该上限。
2. 在**管理员面板 → 用户**的列表中可随时调整单个账户的存储配额，详见[用户管理](/zh-CN/getting-started/deployment/admin-panel#user-management)，新限额立即生效。

- 配额统计该用户上传与保存的全部文件占用空间。
- 达到上限后新写入会被拒绝，既有数据保持完整。
- 模型 token 消耗由[请求检查器](/zh-CN/operations/diagnostics/request-inspector)单独记录，与磁盘存储配额相互独立。

## 第四步：验证并查看服务端日志

1. 在浏览器隐私窗口打开 Luker 登录页，确认已启用的**创建账户**、**GitHub** 或 **Discord** 登录按钮正常显示。
2. 登录普通用户后打开[存储审查](/zh-CN/operations/sync/storage-inspector)，核对顶部存储配额条与所设上限一致。
3. 管理员可在[日志系统](/zh-CN/operations/diagnostics/logging)中查看并导出服务端启动、请求与错误日志；对外分享前请先检查并脱敏敏感密钥。

## 相关页面

- [管理员面板](/zh-CN/getting-started/deployment/admin-panel) —— 可视化配置中心、原始 YAML 编辑器与用户管理
- [鉴权与安全](/zh-CN/getting-started/deployment/authentication) —— Basic Auth、多用户、密码重置与 SSO
- [基础配置](/zh-CN/getting-started/deployment/configuration) —— 监听地址、HTTPS 与账户配置
- [日志系统](/zh-CN/operations/diagnostics/logging) —— 查看与导出前端与服务端日志
- [请求检查器](/zh-CN/operations/diagnostics/request-inspector) —— token 消耗记录
