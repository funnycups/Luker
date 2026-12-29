# 设备授权与个人访问令牌

Luker 实现了遵循 **RFC 8628** 标准的 **OAuth 2.0 Device Authorization Grant** 以及 **RFC 8414** 服务器元数据发现接口，供外部桌面应用、命令行工具、浏览器扩展与自动化脚本在免预注册客户端密钥的情况下安全接入任意自托管 Luker 实例。

用户在浏览器确认页批准授权后，服务端以当前登录帐户签发标准**个人访问令牌** `lkr_...`，后续请求携带 `Authorization: Bearer <token>` 即可调用 Luker 接口，且令牌生命周期与浏览器会话解耦。

## 信任模型与 `client_id` 语义

自托管 Luker 实例没有中心化的应用注册中心，`client_id` 作为非可信公共客户端标识使用：

- 任意外部程序均可直接传入自有 `client_id` 与 `client_name`，无需提前在服务端登记。
- `client_id` 不会跳过浏览器人工确认页，也不会赋予任何额外权限。
- 服务端按 RFC 8628 第 3.4 节在 `/authorize` 与 `/token` 之间强绑定校验 `client_id`，过滤控制字符，并在 `/device-auth` 页面以纯文本展示客户端名称、核对码与请求来源 IP。
- 签发后的令牌继承批准该请求的帐户权限；在多用户模式下，服务端日志、后端性能、服务端运行源码、服务器配置与堆快照接口仍仅对管理员开放。

## RFC 8414 服务器元数据发现

请求公开接口 `GET /.well-known/oauth-authorization-server` 可自动发现设备授权端点：

```http
GET /.well-known/oauth-authorization-server HTTP/1.1
Host: luker.example.com
```

```json
{
  "issuer": "https://luker.example.com",
  "device_authorization_endpoint": "https://luker.example.com/api/users/device-auth/authorize",
  "token_endpoint": "https://luker.example.com/api/users/device-auth/token",
  "grant_types_supported": [
    "urn:ietf:params:oauth:grant-type:device_code"
  ],
  "response_types_supported": [],
  "token_endpoint_auth_methods_supported": ["none"],
  "scopes_supported": ["full"]
}
```

Go、Python、Rust、Node.js 或 Swift 中的标准 OAuth 2.0 Device Flow 库可直接读取该元数据初始化客户端。

## 第一步：申请设备码与核对码

向 `device_authorization_endpoint` 发送 `POST /api/users/device-auth/authorize`，同时支持 RFC 8628 标准的 `application/x-www-form-urlencoded` 与 `application/json` 请求体，无需携带会话 Cookie 或 CSRF 令牌：

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| 字段 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `client_id` | 否 | `luker-cli` | 外部应用的公共标识 |
| `client_name` | 否 | 同 `client_id` | 展示在浏览器确认页上的应用名称 |
| `scope` | 否 | `full` | 标准 OAuth 权限范围字段 |
| `label` | 否 | 同 `client_name` | 建议写入个人访问令牌的备注名称，用户可在确认页修改 |
| `expires_in_days` | 否 | `null` | 可选的令牌有效正整数天数，用户可在确认页修改 |

成功响应返回 `200 OK` 并附带 `Cache-Control: no-store` 与 `Pragma: no-cache`：

```json
{
  "device_code": "a4f9...64位十六进制串...",
  "user_code": "BCDF-GHJK",
  "verification_uri": "https://luker.example.com/device-auth",
  "verification_uri_complete": "https://luker.example.com/device-auth?user_code=BCDF-GHJK",
  "expires_in": 600,
  "interval": 2
}
```

- `user_code` 采用 RFC 8628 第 6.1 节推荐的无歧义字符集 `BCDFGHJKLMNPQRSTVWXZ` 并格式化为 `XXXX-XXXX`，查询时自动忽略大小写、空格与连字符。
- `device_code` 仅由客户端进程私密保存，禁止展示给终端用户或写入外部对话日志。
- 该端点按来源 IP 施加频率限制，超限时返回 `429`、`{"error": "slow_down"}` 及 `Retry-After` 响应头。

## 第二步：引导用户在浏览器批准

引导用户打开 `verification_uri_complete`，或在无法直达链接的设备上展示 `verification_uri` 与 `user_code` 供手动输入。

![浏览器设备授权确认页面，展示核对码、客户端标识、当前帐户角色、令牌名称与有效期输入以及拒绝和批准按钮](/images/cli-and-mcp/01-device-auth-approve.png)

- 若浏览器尚未登录 Luker，`/device-auth` 会携带经同源安全校验的返回路径重定向至 `/login`，登录完成后自动跳回 `/device-auth`。
- 用户在确认页核对 `user_code`、按需调整令牌名称或有效天数后点击**批准**或**拒绝**。审批接口强制校验已登录会话与 CSRF 令牌。

## 第三步：轮询领取访问令牌

至少间隔 `interval` 秒向 `token_endpoint` 发送 `POST /api/users/device-auth/token`，支持 `application/x-www-form-urlencoded` 与 `application/json`：

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### 轮询错误码

以下错误按 RFC 8628 第 3.5 节返回 HTTP `400` 或 `429`：

| `error` | 含义 | 客户端处理方式 |
|---------|------|----------------|
| `authorization_pending` | 用户尚未操作 | 等待 `interval` 秒后继续轮询 |
| `slow_down` | 轮询频率高于当前最小间隔 | 按响应中的 `interval` 延长轮询间隔，未返回时增加 2 秒 |
| `access_denied` | 用户点击了拒绝 | 停止轮询并提示授权取消 |
| `expired_token` | 设备码已过期、不存在或已被领取 | 停止轮询，需要时重新发起授权 |
| `invalid_grant` | `client_id` 与发起授权时不一致 | 停止轮询并修正客户端参数 |
| `unsupported_grant_type` | `grant_type` 不是 `urn:ietf:params:oauth:grant-type:device_code` | 修正请求体 |
| `invalid_request` | 缺少必填字段 `device_code` 或 `client_id` | 修正请求体 |
| `temporarily_unavailable` | 服务端待审批设备授权队列已满，返回 HTTP `503` | 稍候重试发起授权 |

### 批准成功响应

用户点击批准后，下一次轮询返回 `200 OK` 与 `Cache-Control: no-store`：

```json
{
  "access_token": "lkr_0123456789abcdef.<64位十六进制密钥>",
  "token_type": "Bearer",
  "scope": "full",
  "expires_in": 7776000,
  "token_id": "0123456789abcdef",
  "handle": "alice",
  "is_admin": false
}
```

- 仅当签发的令牌设有有效期时返回 `expires_in`。
- **一次性领取**：服务端返回明文 `access_token` 后立即从内存中擦除该记录，再次拿同一 `device_code` 轮询会返回 `expired_token`。
- 客户端应将 `access_token` 存入系统钥匙串或权限为 `0600` 的配置文件。

## 使用签发后的令牌调用 Luker 接口

在每次 HTTP 请求头中附带令牌：

```http
Authorization: Bearer lkr_0123456789abcdef.<64位十六进制密钥>
```

- **免 CSRF 握手**：通过认证的 Bearer 令牌请求直接豁免服务端 CSRF 校验，服务端以 SHA-256 常量时间比对校验令牌哈希。
- **HTTP Basic Auth 兼容**：RFC 8414 发现端点、RFC 8628 授权发起与轮询端点以及携带有效 `lkr_` Bearer 令牌的请求会跳过 Basic Auth 质询，而浏览器确认页 `/device-auth` 及审批端点继续受 Basic Auth、登录态与 CSRF 保护；格式错误、已吊销、已过期或对应帐户已禁用的 `lkr_` 令牌一律返回 `401 Unauthorized`，绝不回退为匿名或默认用户。
- **独立生命周期**：修改浏览器密码或注销所有浏览器会话不会令个人访问令牌失效；仅在**帐户 → API 令牌**或调用 `DELETE /api/users/tokens/:id` 显式吊销、到达过期时间、执行重置全部数据、帐户被禁用或被删除时失效。
- **接口覆盖范围**：该令牌可用于全部传统 Luker REST 接口 `/api/*` 以及服务端虚拟文件系统接口 `/api/ai/vfs/*`、`/api/ai/bash` 与 `/api/ai/turns/*`。

## 最小接入示例

```js
const baseUrl = 'https://luker.example.com';

// 1. 通过 RFC 8414 自动发现端点
const meta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then(r => r.json());

// 2. 发起 RFC 8628 设备授权
const start = await fetch(meta.device_authorization_endpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: 'my-tool',
    client_name: 'My Luker Tool',
    scope: 'full',
  }),
}).then(r => r.json());

console.log(`请打开 ${start.verification_uri_complete} 并确认核对码 ${start.user_code}`);

// 3. 按间隔轮询直至批准、拒绝或过期
let intervalMs = (start.interval || 2) * 1000;
while (true) {
  await new Promise(r => setTimeout(r, intervalMs));
  const res = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: start.device_code,
      client_id: 'my-tool',
    }),
  });
  const body = await res.json();
  if (res.ok && body.access_token) {
    console.log('已授权帐户:', body.handle, 'token_id:', body.token_id);
    break;
  }
  if (body.error === 'authorization_pending') continue;
  if (body.error === 'slow_down') {
    intervalMs = (body.interval ? body.interval * 1000 : intervalMs + 2000);
    continue;
  }
  throw new Error(`设备授权终止 (${body.error}): ${body.error_description}`);
}
```

## 相关页面

- [CLI 与 MCP 服务](/zh-CN/advanced/workbench/cli-and-mcp) —— 基于 `@funnycups/luker-cli` 的官方参考客户端
- [后端插件开发](/zh-CN/development/server-plugin) —— 服务端领域服务与 `context.ai`
- [前端插件开发](/zh-CN/development/frontend-plugin) —— 扩展清单技能声明与 `VFS_MUTATED` 事件订阅
