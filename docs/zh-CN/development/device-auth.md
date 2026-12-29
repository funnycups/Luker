# 设备授权与个人访问令牌

Luker 实现了 **RFC 8628** OAuth 2.0 Device Authorization Grant 与 **RFC 8414** 服务器元数据发现接口，供桌面应用、命令行工具、浏览器扩展与外部脚本在免预注册的情况下接入任意自托管 Luker 实例。

外部应用可自行传入 `client_id` 与 `client_name`。用户在浏览器确认页点击**批准**后，服务端以当前登录帐户签发前缀为 `lkr_` 的个人访问令牌；后续请求携带 `Authorization: Bearer <token>` 即可按该帐户权限调用 Luker API。

## RFC 8414 元数据发现

请求公开接口 `GET /.well-known/oauth-authorization-server` 获取设备授权端点，标准 OAuth 2.0 Device Flow 客户端库可直接以此元数据初始化：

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

## 第一步：申请设备码与核对码

向 `POST /api/users/device-auth/authorize` 发送请求，支持 `application/x-www-form-urlencoded` 与 `application/json` 请求体，无需携带会话 Cookie 或 CSRF 令牌：

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| 字段 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `client_id` | 否 | `luker-cli` | 外部应用自定义标识，轮询 `/token` 时须保持一致 |
| `client_name` | 否 | 同 `client_id` | 显示在浏览器确认页上的应用名称 |
| `scope` | 否 | `full` | 标准 OAuth 权限范围字段 |
| `label` | 否 | 同 `client_name` | 建议写入令牌的备注名称，用户可在确认页修改 |
| `expires_in_days` | 否 | `null` | 可选的正整数有效天数，用户可在确认页修改 |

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

- `user_code` 采用无歧义字符集 `BCDFGHJKLMNPQRSTVWXZ` 并格式化为 `XXXX-XXXX`，查询时自动忽略大小写、空格与连字符。
- `device_code` 仅由客户端进程私密保存，禁止展示给终端用户或写入外部对话记录。
- 该端点按来源 IP 施加频率限制，超限时返回 `429`、`{"error": "slow_down"}` 及 `Retry-After` 响应头。

## 第二步：引导用户在浏览器批准

引导用户打开 `verification_uri_complete`，或在无法直达链接的设备上展示 `verification_uri` 与 `user_code` 供手动输入。

![浏览器设备授权确认页面，展示核对码、客户端标识、当前帐户角色、令牌名称与有效期输入以及拒绝和批准按钮](/images/cli-and-mcp/01-device-auth-approve.png)

- 浏览器尚未登录 Luker 时，`/device-auth` 自动重定向至 `/login`，登录完成后跳回当前确认页。
- 用户核对页面显示的 `user_code`、应用名称与来源 IP，按需修改令牌名称或有效天数后点击**批准**或**拒绝**。审批接口强制校验已登录会话与 CSRF 令牌。

## 第三步：轮询领取访问令牌

至少间隔 `interval` 秒向 `POST /api/users/device-auth/token` 发送轮询请求，支持 `application/x-www-form-urlencoded` 与 `application/json`：

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### 轮询错误码

以下错误按 RFC 8628 第 3.5 节返回 HTTP `400`、`429` 或 `503`：

| `error` | 含义 | 客户端处理方式 |
|---------|------|----------------|
| `authorization_pending` | 用户尚未操作 | 等待 `interval` 秒后继续轮询 |
| `slow_down` | 轮询频率高于当前最小间隔 | 按响应中的 `interval` 延长间隔，未返回时增加 2 秒 |
| `access_denied` | 用户点击了**拒绝** | 停止轮询并提示授权取消 |
| `expired_token` | 设备码已过期、不存在或已被领取 | 停止轮询，需要时重新发起授权 |
| `invalid_grant` | `client_id` 与发起授权时不一致 | 停止轮询并修正客户端参数 |
| `unsupported_grant_type` | `grant_type` 不是 `urn:ietf:params:oauth:grant-type:device_code` | 修正请求体 |
| `invalid_request` | 缺少必填字段 `device_code` 或 `client_id` | 修正请求体 |
| `temporarily_unavailable` | 服务端待审批队列已满，返回 HTTP `503` | 稍后重试发起授权 |

### 批准成功响应

用户点击**批准**后，下一次轮询返回 `200 OK` 与 `Cache-Control: no-store`：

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
- 服务端返回明文 `access_token` 后立即从内存中擦除该记录，再次使用同一 `device_code` 轮询会返回 `expired_token`。
- 客户端应将 `access_token` 存入系统钥匙串或仅当前用户可读写的配置文件。

## 使用令牌调用 Luker API

在每次 HTTP 请求头中附带签发后的令牌：

```http
Authorization: Bearer lkr_0123456789abcdef.<64位十六进制密钥>
```

- 携带有效 `lkr_` Bearer 令牌的请求直接跳过 CSRF 与 HTTP Basic Auth 校验；格式错误、已吊销、已过期或对应帐户已禁用的令牌均返回 `401 Unauthorized`。
- 令牌与浏览器会话解耦，修改密码或注销其他设备后持续有效，仅在**用户设置 → 帐户 → API 令牌**或调用 `DELETE /api/users/tokens/:id` 吊销、到期、重置全部数据或帐户停用删除时失效。
- 令牌继承批准该请求的帐户权限；多用户模式下，管理员接口、服务器配置、服务端日志与后端性能诊断仅对管理员帐户开放。

### 账户与令牌接口

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/users/me` | 获取当前认证帐户的 `handle`、`name`、`admin` 等信息 |
| `GET` | `/api/users/tokens` | 列出当前帐户全部个人访问令牌的元数据 |
| `POST` | `/api/users/tokens` | 签发新令牌，JSON 请求体支持 `label` 与 `expiresInDays` |
| `DELETE` | `/api/users/tokens/:id` | 吊销指定令牌 |

### 虚拟文件系统与事务接口

读写角色卡、世界书、聊天记录、预设、设置、技能与扩展状态推荐使用统一的 `/api/ai/*` 虚拟文件系统接口。经由该组接口的写入自动适配文件系统、SQLite、MySQL 与 PostgreSQL 存储引擎，热刷新已打开的浏览器标签页并接入事务撤销：

| 方法 | 路径 | 请求参数与说明 |
|------|------|----------------|
| `POST` | `/api/ai/vfs/list` | 枚举目录条目，请求体 `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/stat` | 查询路径类型、字节数与修改时间，请求体 `{ path }` |
| `POST` | `/api/ai/vfs/read` | 按行读取 UTF-8 文本，请求体 `{ path, offset?, limit? }` |
| `POST` | `/api/ai/vfs/write` | 覆盖写入或删除文件，请求体 `{ path, content, delete?, recursive?, force? }` |
| `POST` | `/api/ai/vfs/edit` | 精确锚点替换，请求体 `{ path, old_string, new_string, replace_all? }` 或 `{ path, edits }` |
| `POST` | `/api/ai/vfs/mv` | 移动或原子重命名，请求体 `{ src, dest }` |
| `POST` | `/api/ai/vfs/mkdir` | 创建目录，请求体 `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/rm` | 删除文件或目录，请求体 `{ path, recursive?, force? }` |
| `GET` | `/api/ai/vfs/raw?path=...` | 下载原始二进制字节流，如头像 PNG 或字体文件 |
| `PUT` | `/api/ai/vfs/raw?path=...` | 以原始二进制请求体上传文件 |
| `POST` | `/api/ai/vfs/bash` | 在服务端沙箱中对虚拟文件系统执行检索命令，请求体 `{ command, cwd? }` |
| `POST` | `/api/ai/turns/begin` | 开启事务以合并多步写入，请求体 `{ turnId?, source? }`；单次持久化写入省略 `turnId` 时自动生成并提交可撤销事务 |
| `GET` | `/api/ai/turns` | 列出已记录的事务历史 |
| `GET` | `/api/ai/turns/:turnId` | 获取指定事务的统一差异摘要 |
| `POST` | `/api/ai/turns/finalize` | 提交并锁定活跃事务，请求体 `{ turnId }` |
| `POST` | `/api/ai/turns/revert` | 按三路合并回退整轮事务或指定资源，请求体 `{ turnId, resourceIds? }` |
| `POST` | `/api/ai/page/action` | 向已连接的浏览器标签页发起页面桥接动作，请求体 `{ action, params?, tabId? }` |

常用虚拟路径：

- `/env.json` —— 运行环境、活跃标签页指针、已启用扩展与管理员标识
- `/character/catalog.json` 与 `/character/by-avatar/<avatar>/card.json` —— 角色目录与角色卡正文
- `/character/by-avatar/<avatar>/avatar.png` 与 `/character/by-avatar/<avatar>/card-app/` —— 角色头像与 CardApp 文件树
- `/worldbooks/all/<name>/entries/` —— 世界书条目集合
- `/chats/by-character/<avatar>/<chat>/` —— 指定角色的聊天楼层、状态与记忆图数据
- `/preset/<apiId>/<name>.json` —— 全局对话与推理预设
- `/settings/` —— 用户设置、变量、正则脚本与扩展配置
- `/skills/index.json` 与 `/skills/` —— 技能索引、内置 schema 文档与扩展技能正文

### 业务 REST 接口

Bearer 令牌同样适用于 Luker 既有业务路由，覆盖 `/api/characters/*`、`/api/chats/*`、`/api/groups/*`、`/api/worldinfo/*`、`/api/presets/*`、`/api/settings/*`、`/api/state/*`、`/api/skills/*`、`/api/search/*`、`/api/backups/*`、`/api/stats/get` 与 `/api/tokenizers/*`。常用路由与 RFC 6902 JSON Patch 规则详见[底层端点参考](/zh-CN/development/extension-api/low-level-endpoints)。

## 最小接入示例

以下 Node.js 示例演示发现端点、发起授权、轮询领取令牌，并随即调用 `/api/users/me` 与 `/api/ai/vfs/read`：

```js
const baseUrl = 'https://luker.example.com';

// 1. 发现 RFC 8414 元数据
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

// 3. 轮询直至批准、拒绝或过期
let accessToken = '';
let intervalMs = (start.interval || 2) * 1000;
while (!accessToken) {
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
    accessToken = body.access_token;
    break;
  }
  if (body.error === 'authorization_pending') continue;
  if (body.error === 'slow_down') {
    intervalMs = body.interval ? body.interval * 1000 : intervalMs + 2000;
    continue;
  }
  throw new Error(`设备授权终止 (${body.error}): ${body.error_description}`);
}

// 4. 使用 Bearer 令牌调用账户接口与虚拟文件系统接口
const authHeaders = { Authorization: `Bearer ${accessToken}` };

const me = await fetch(`${baseUrl}/api/users/me`, { headers: authHeaders }).then(r => r.json());
console.log('当前帐户:', me.handle, '管理员:', me.admin);

const catalog = await fetch(`${baseUrl}/api/ai/vfs/read`, {
  method: 'POST',
  headers: { ...authHeaders, 'Content-Type': 'application/json' },
  body: JSON.stringify({ path: '/character/catalog.json' }),
}).then(r => r.json());
console.log(catalog.content);
```

## 相关页面

- [CLI 与 MCP 服务](/zh-CN/advanced/workbench/cli-and-mcp) —— 基于 `@funnycups/luker-cli` 的官方参考客户端
- [底层端点参考](/zh-CN/development/extension-api/low-level-endpoints) —— 传统业务 REST 路由与 JSON Patch 格式
- [后端插件开发](/zh-CN/development/server-plugin) —— 服务端领域服务与 `context.ai`
- [前端插件开发](/zh-CN/development/frontend-plugin) —— 扩展清单技能声明与 `VFS_MUTATED` 事件订阅
