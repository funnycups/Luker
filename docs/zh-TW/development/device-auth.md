# 裝置授權與個人存取權杖

Luker 實作了 **RFC 8628** OAuth 2.0 Device Authorization Grant 與 **RFC 8414** 伺服器中繼資料探索介面，供桌面應用程式、指令列工具、瀏覽器擴充功能與外部腳本在免預註冊的情況下接入任意自託管 Luker 實例。

外部應用程式可自行傳入 `client_id` 與 `client_name`。使用者於瀏覽器確認頁點擊**批准**後，伺服器以目前登入帳號簽發前綴為 `lkr_` 的個人存取權杖；後續請求攜帶 `Authorization: Bearer <token>` 即可依該帳號權限呼叫 Luker API。

## RFC 8414 中繼資料探索

請求公開介面 `GET /.well-known/oauth-authorization-server` 取得裝置授權端點，標準 OAuth 2.0 Device Flow 用戶端函式庫可直接以此中繼資料初始化：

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

## 第一步：申請裝置碼與核對碼

向 `POST /api/users/device-auth/authorize` 傳送請求，支援 `application/x-www-form-urlencoded` 與 `application/json` 請求體，無須攜帶工作階段 Cookie 或 CSRF 權杖：

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| 欄位 | 必填 | 預設值 | 說明 |
|------|------|--------|------|
| `client_id` | 否 | `luker-cli` | 外部應用程式自訂識別，輪詢 `/token` 時須保持一致 |
| `client_name` | 否 | 同 `client_id` | 顯示在瀏覽器確認頁上的應用程式名稱 |
| `scope` | 否 | `full` | 標準 OAuth 權限範圍欄位 |
| `label` | 否 | 同 `client_name` | 建議寫入權杖的備註名稱，使用者可在確認頁修改 |
| `expires_in_days` | 否 | `null` | 可選的正整數有效天數，使用者可在確認頁修改 |

成功回應回傳 `200 OK` 並附帶 `Cache-Control: no-store` 與 `Pragma: no-cache`：

```json
{
  "device_code": "a4f9...64位十六進位字串...",
  "user_code": "BCDF-GHJK",
  "verification_uri": "https://luker.example.com/device-auth",
  "verification_uri_complete": "https://luker.example.com/device-auth?user_code=BCDF-GHJK",
  "expires_in": 600,
  "interval": 2
}
```

- `user_code` 採用無歧義字元集 `BCDFGHJKLMNPQRSTVWXZ` 並格式化為 `XXXX-XXXX`，查詢時自動忽略大小寫、空白與連字號。
- `device_code` 僅由用戶端處理程序私密保存，禁止展示給終端使用者或寫入外部對話紀錄。
- 該端點依來源 IP 施加頻率限制，超限時回傳 `429`、`{"error": "slow_down"}` 及 `Retry-After` 回應標頭。

## 第二步：引導使用者於瀏覽器批准

引導使用者開啟 `verification_uri_complete`，或於無法直達連結的裝置上展示 `verification_uri` 與 `user_code` 供手動輸入。

![瀏覽器裝置授權確認頁面，展示核對碼、用戶端識別、目前帳號角色、權杖名稱與有效天數輸入以及拒絕與批准按鈕](/images/cli-and-mcp/01-device-auth-approve.png)

- 瀏覽器尚未登入 Luker 時，`/device-auth` 自動重新導向至 `/login`，登入完成後跳回目前確認頁。
- 使用者核對頁面顯示的 `user_code`、應用程式名稱與來源 IP，依需修改權杖名稱或有效天數後點擊**批准**或**拒絕**。審批介面強制校驗已登入工作階段與 CSRF 權杖。

## 第三步：輪詢領取存取權杖

至少間隔 `interval` 秒向 `POST /api/users/device-auth/token` 傳送輪詢請求，支援 `application/x-www-form-urlencoded` 與 `application/json`：

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### 輪詢錯誤碼

以下錯誤依 RFC 8628 第 3.5 節回傳 HTTP `400`、`429` 或 `503`：

| `error` | 含義 | 用戶端處理方式 |
|---------|------|----------------|
| `authorization_pending` | 使用者尚未操作 | 等待 `interval` 秒後繼續輪詢 |
| `slow_down` | 輪詢頻率高於目前最小間隔 | 依回應中的 `interval` 延長間隔，未回傳時增加 2 秒 |
| `access_denied` | 使用者點擊了**拒絕** | 停止輪詢並提示授權取消 |
| `expired_token` | 裝置碼已過期、不存在或已被領取 | 停止輪詢，需要時重新發起授權 |
| `invalid_grant` | `client_id` 與發起授權時不一致 | 停止輪詢並修正用戶端參數 |
| `unsupported_grant_type` | `grant_type` 不是 `urn:ietf:params:oauth:grant-type:device_code` | 修正請求體 |
| `invalid_request` | 缺少必填欄位 `device_code` 或 `client_id` | 修正請求體 |
| `temporarily_unavailable` | 伺服器待審核佇列已滿，回傳 HTTP `503` | 稍後重試發起授權 |

### 批准成功回應

使用者點擊**批准**後，下一次輪詢回傳 `200 OK` 與 `Cache-Control: no-store`：

```json
{
  "access_token": "lkr_0123456789abcdef.<64位十六進位金鑰>",
  "token_type": "Bearer",
  "scope": "full",
  "expires_in": 7776000,
  "token_id": "0123456789abcdef",
  "handle": "alice",
  "is_admin": false
}
```

- 僅當簽發的權杖設有有效期時回傳 `expires_in`。
- 伺服器回傳明文 `access_token` 後立即從記憶體中抹除該紀錄，再次使用同一 `device_code` 輪詢會回傳 `expired_token`。
- 用戶端應將 `access_token` 存入系統鑰匙圈或僅目前使用者可讀寫的設定檔。

## 使用權杖呼叫 Luker API

於每次 HTTP 請求標頭中附帶簽發後的權杖：

```http
Authorization: Bearer lkr_0123456789abcdef.<64位十六進位金鑰>
```

- 攜帶有效 `lkr_` Bearer 權杖的請求直接略過 CSRF 與 HTTP Basic Auth 校驗；格式錯誤、已撤銷、已過期或對應帳號已停用的權杖均回傳 `401 Unauthorized`。
- 權杖與瀏覽器工作階段解耦，變更密碼或登出其他裝置後持續有效，僅於**使用者設定 → 帳號 → API 權杖**或呼叫 `DELETE /api/users/tokens/:id` 撤銷、到期、重設全部資料或帳號停用刪除時失效。
- 權杖繼承批准該請求的帳號權限；多使用者模式下，管理員介面、伺服器設定、伺服器日誌與後端效能診斷僅對管理員帳號開放。

### 帳號與權杖介面

| 方法 | 路徑 | 說明 |
|------|------|------|
| `GET` | `/api/users/me` | 取得目前認證帳號的 `handle`、`name`、`admin` 等資訊 |
| `GET` | `/api/users/tokens` | 列出目前帳號全部個人存取權杖的中繼資料 |
| `POST` | `/api/users/tokens` | 簽發新權杖，JSON 請求體支援 `label` 與 `expiresInDays` |
| `DELETE` | `/api/users/tokens/:id` | 撤銷指定權杖 |

### 虛擬檔案系統與事務介面

讀寫角色卡、世界書、聊天紀錄、預設、設定、技能與擴充功能狀態推薦使用統一的 `/api/ai/*` 虛擬檔案系統介面。經由該組介面的寫入自動適配檔案系統、SQLite、MySQL 與 PostgreSQL 儲存引擎，即時更新已開啟的瀏覽器分頁並接入事務復原：

| 方法 | 路徑 | 請求參數與說明 |
|------|------|----------------|
| `POST` | `/api/ai/vfs/list` | 列舉目錄項目，請求體 `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/stat` | 查詢路徑類型、位元組數與修改時間，請求體 `{ path }` |
| `POST` | `/api/ai/vfs/read` | 依行讀取 UTF-8 文字，請求體 `{ path, offset?, limit? }` |
| `POST` | `/api/ai/vfs/write` | 覆寫或刪除檔案，請求體 `{ path, content, delete?, recursive?, force? }` |
| `POST` | `/api/ai/vfs/edit` | 精確錨點取代，請求體 `{ path, old_string, new_string, replace_all? }` 或 `{ path, edits }` |
| `POST` | `/api/ai/vfs/mv` | 移動或原子重新命名，請求體 `{ src, dest }` |
| `POST` | `/api/ai/vfs/mkdir` | 建立目錄，請求體 `{ path, recursive? }` |
| `POST` | `/api/ai/vfs/rm` | 刪除檔案或目錄，請求體 `{ path, recursive?, force? }` |
| `GET` | `/api/ai/vfs/raw?path=...` | 下載原始二進位位元組流，如頭像 PNG 或字型檔 |
| `PUT` | `/api/ai/vfs/raw?path=...` | 以原始二進位請求體上傳檔案 |
| `POST` | `/api/ai/vfs/bash` | 在伺服端沙箱中對虛擬檔案系統執行檢索指令，請求體 `{ command, cwd? }` |
| `POST` | `/api/ai/turns/begin` | 開啟事務以合併多步寫入，請求體 `{ turnId?, source? }`；單次持久化寫入省略 `turnId` 時自動建立並提交可復原事務 |
| `GET` | `/api/ai/turns` | 列出已記錄的事務歷史 |
| `GET` | `/api/ai/turns/:turnId` | 取得指定事務的統一差異摘要 |
| `POST` | `/api/ai/turns/finalize` | 提交並鎖定作用中事務，請求體 `{ turnId }` |
| `POST` | `/api/ai/turns/revert` | 依三路合併回退整輪事務或指定資源，請求體 `{ turnId, resourceIds? }` |
| `POST` | `/api/ai/page/action` | 向已連線的瀏覽器分頁發起頁面橋接動作，請求體 `{ action, params?, tabId? }` |

常用虛擬路徑：

- `/env.json` —— 執行環境、作用中分頁指標、已啟用擴充功能與管理員識別
- `/character/catalog.json` 與 `/character/by-avatar/<avatar>/card.json` —— 角色目錄與角色卡正文
- `/character/by-avatar/<avatar>/avatar.png` 與 `/character/by-avatar/<avatar>/card-app/` —— 角色頭像與 CardApp 檔案樹
- `/worldbooks/all/<name>/entries/` —— 世界書條目集合
- `/chats/by-character/<avatar>/<chat>/` —— 指定角色的聊天樓層、狀態與記憶圖資料
- `/preset/<apiId>/<name>.json` —— 全域對話與推理預設
- `/settings/` —— 使用者設定、變數、正則腳本與擴充功能設定
- `/skills/index.json` 與 `/skills/` —— 技能索引、內建 schema 文件與擴充功能技能正文

### 業務 REST 介面

Bearer 權杖同樣適用於 Luker 既有業務路由，涵蓋 `/api/characters/*`、`/api/chats/*`、`/api/groups/*`、`/api/worldinfo/*`、`/api/presets/*`、`/api/settings/*`、`/api/state/*`、`/api/skills/*`、`/api/search/*`、`/api/backups/*`、`/api/stats/get` 與 `/api/tokenizers/*`。常用路由與 RFC 6902 JSON Patch 規則詳見[底層端點參考](/zh-TW/development/extension-api/low-level-endpoints)。

## 最小接入範例

以下 Node.js 範例示範探索端點、發起授權、輪詢領取權杖，並隨即呼叫 `/api/users/me` 與 `/api/ai/vfs/read`：

```js
const baseUrl = 'https://luker.example.com';

// 1. 探索 RFC 8414 中繼資料
const meta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then(r => r.json());

// 2. 發起 RFC 8628 裝置授權
const start = await fetch(meta.device_authorization_endpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: 'my-tool',
    client_name: 'My Luker Tool',
    scope: 'full',
  }),
}).then(r => r.json());

console.log(`請開啟 ${start.verification_uri_complete} 並確認核對碼 ${start.user_code}`);

// 3. 輪詢直至批准、拒絕或過期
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
  throw new Error(`裝置授權終止 (${body.error}): ${body.error_description}`);
}

// 4. 使用 Bearer 權杖呼叫帳號介面與虛擬檔案系統介面
const authHeaders = { Authorization: `Bearer ${accessToken}` };

const me = await fetch(`${baseUrl}/api/users/me`, { headers: authHeaders }).then(r => r.json());
console.log('目前帳號:', me.handle, '管理員:', me.admin);

const catalog = await fetch(`${baseUrl}/api/ai/vfs/read`, {
  method: 'POST',
  headers: { ...authHeaders, 'Content-Type': 'application/json' },
  body: JSON.stringify({ path: '/character/catalog.json' }),
}).then(r => r.json());
console.log(catalog.content);
```

## 相關頁面

- [CLI 與 MCP 服務](/zh-TW/advanced/workbench/cli-and-mcp) —— 基於 `@funnycups/luker-cli` 的官方參考用戶端
- [底層端點參考](/zh-TW/development/extension-api/low-level-endpoints) —— 傳統業務 REST 路由與 JSON Patch 格式
- [後端外掛開發](/zh-TW/development/server-plugin) —— 伺服端領域服務與 `context.ai`
- [前端外掛開發](/zh-TW/development/frontend-plugin) —— 擴充清單技能宣告與 `VFS_MUTATED` 事件訂閱
