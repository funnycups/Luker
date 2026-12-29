# 裝置授權與個人存取權杖

Luker 實作了遵循 **RFC 8628** 標準的 **OAuth 2.0 Device Authorization Grant** 以及 **RFC 8414** 伺服器中繼資料探索介面，供外部桌面應用程式、指令列工具、瀏覽器擴充功能與自動化腳本在免預註冊用戶端金鑰的情況下安全接入任意自託管 Luker 實例。

使用者在瀏覽器確認頁核准授權後，伺服器以目前登入帳號簽發標準**個人存取權杖** `lkr_...`，後續請求攜帶 `Authorization: Bearer <token>` 即可呼叫 Luker 介面，且權杖生命週期與瀏覽器工作階段解耦。

## 信任模型與 `client_id` 語意

自託管 Luker 實例沒有中心化的應用程式註冊中心，`client_id` 作為非可信公共用戶端識別使用：

- 任意外部程式均可直接傳入自有 `client_id` 與 `client_name`，無須提前在伺服端登記。
- `client_id` 不會略過瀏覽器人工確認頁，也不會賦予任何額外權限。
- 伺服器依 RFC 8628 第 3.4 節於 `/authorize` 與 `/token` 之間強綁定校驗 `client_id`，過濾控制字元，並於 `/device-auth` 頁面以純文字展示用戶端名稱、核對碼與請求來源 IP。
- 簽發後的權杖繼承核准該請求的帳號權限；在多使用者模式下，伺服器日誌、後端效能、伺服端執行原始碼、伺服器設定與堆積快照介面仍僅對管理員開放。

## RFC 8414 伺服器中繼資料探索

請求公開介面 `GET /.well-known/oauth-authorization-server` 可自動探索裝置授權端點：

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

Go、Python、Rust、Node.js 或 Swift 中的標準 OAuth 2.0 Device Flow 函式庫可直接讀取該中繼資料初始化用戶端。

## 第一步：申請裝置碼與核對碼

向 `device_authorization_endpoint` 傳送 `POST /api/users/device-auth/authorize`，同時支援 RFC 8628 標準的 `application/x-www-form-urlencoded` 與 `application/json` 請求體，無須攜帶工作階段 Cookie 或 CSRF 權杖：

```http
POST /api/users/device-auth/authorize HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

client_id=my-card-editor&client_name=My%20Card%20Editor&scope=full&label=Laptop&expires_in_days=90
```

| 欄位 | 必填 | 預設值 | 說明 |
|------|------|--------|------|
| `client_id` | 否 | `luker-cli` | 外部應用程式的公共識別 |
| `client_name` | 否 | 同 `client_id` | 展示在瀏覽器確認頁上的應用程式名稱 |
| `scope` | 否 | `full` | 標準 OAuth 權限範圍欄位 |
| `label` | 否 | 同 `client_name` | 建議寫入個人存取權杖的備註名稱，使用者可在確認頁修改 |
| `expires_in_days` | 否 | `null` | 可選的權杖有效正整數天數，使用者可在確認頁修改 |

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

- `user_code` 採用 RFC 8628 第 6.1 節推薦的無歧義字元集 `BCDFGHJKLMNPQRSTVWXZ` 並格式化為 `XXXX-XXXX`，查詢時自動忽略大小寫、空白與連字號。
- `device_code` 僅由用戶端處理程序私密保存，禁止展示給終端使用者或寫入外部對話日誌。
- 該端點依來源 IP 施加頻率限制，超限時回傳 `429`、`{"error": "slow_down"}` 及 `Retry-After` 回應標頭。

## 第二步：引導使用者於瀏覽器核准

引導使用者開啟 `verification_uri_complete`，或於無法直達連結的裝置上展示 `verification_uri` 與 `user_code` 供手動輸入。

![瀏覽器裝置授權確認頁面，展示核對碼、用戶端識別、目前帳號角色、權杖名稱與有效天數輸入以及拒絕與核准按鈕](/images/cli-and-mcp/01-device-auth-approve.png)

- 若瀏覽器尚未登入 Luker，`/device-auth` 會攜帶經同源安全校驗的返回路徑重新導向至 `/login`，登入完成後自動跳回 `/device-auth`。
- 使用者在確認頁核對 `user_code`、依需調整權杖名稱或有效天數後點擊**核准**或**拒絕**。審批介面強制校驗已登入工作階段與 CSRF 權杖。

## 第三步：輪詢領取存取權杖

至少間隔 `interval` 秒向 `token_endpoint` 傳送 `POST /api/users/device-auth/token`，支援 `application/x-www-form-urlencoded` 與 `application/json`：

```http
POST /api/users/device-auth/token HTTP/1.1
Host: luker.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=a4f9...&client_id=my-card-editor
```

### 輪詢錯誤碼

以下錯誤依 RFC 8628 第 3.5 節回傳 HTTP `400` 或 `429`：

| `error` | 含義 | 用戶端處理方式 |
|---------|------|----------------|
| `authorization_pending` | 使用者尚未操作 | 等待 `interval` 秒後繼續輪詢 |
| `slow_down` | 輪詢頻率高於目前最小間隔 | 依回應中的 `interval` 延長輪詢間隔，未回傳時增加 2 秒 |
| `access_denied` | 使用者點擊了拒絕 | 停止輪詢並提示授權取消 |
| `expired_token` | 裝置碼已過期、不存在或已被領取 | 停止輪詢，需要時重新發起授權 |
| `invalid_grant` | `client_id` 與發起授權時不一致 | 停止輪詢並修正用戶端參數 |
| `unsupported_grant_type` | `grant_type` 不是 `urn:ietf:params:oauth:grant-type:device_code` | 修正請求體 |
| `invalid_request` | 缺少必填欄位 `device_code` 或 `client_id` | 修正請求體 |
| `temporarily_unavailable` | 伺服器待審核裝置授權佇列已滿，回傳 HTTP `503` | 稍候重試發起授權 |

### 核准成功回應

使用者點擊核准後，下一次輪詢回傳 `200 OK` 與 `Cache-Control: no-store`：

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
- **一次性領取**：伺服器回傳明文 `access_token` 後立即從記憶體中抹除該紀錄，再次以同一 `device_code` 輪詢會回傳 `expired_token`。
- 用戶端應將 `access_token` 存入系統鑰匙圈或權限為 `0600` 的設定檔。

## 使用簽發後的權杖呼叫 Luker 介面

於每次 HTTP 請求標頭中附帶權杖：

```http
Authorization: Bearer lkr_0123456789abcdef.<64位十六進位金鑰>
```

- **免 CSRF 交握**：通過認證的 Bearer 權杖請求直接豁免伺服端 CSRF 校驗，伺服器以 SHA-256 常數時間比對校驗權杖雜湊。
- **HTTP Basic Auth 相容**：RFC 8414 探索端點、RFC 8628 授權發起與輪詢端點以及攜帶有效 `lkr_` Bearer 權杖的請求會略過 Basic Auth 質詢，而瀏覽器確認頁 `/device-auth` 及核准端點繼續受 Basic Auth、登入狀態與 CSRF 保護；格式錯誤、已撤銷、已過期或對應帳號已停用的 `lkr_` 權杖一律回傳 `401 Unauthorized`，絕不回退為匿名或預設使用者。
- **獨立生命週期**：變更瀏覽器密碼或登出所有瀏覽器工作階段不會令個人存取權杖失效；僅於**帳號 → API 權杖**或呼叫 `DELETE /api/users/tokens/:id` 顯式撤銷、到達過期時間、執行重設全部資料、帳號被停用或被刪除時失效。
- **介面涵蓋範圍**：該權杖可用於全部傳統 Luker REST 介面 `/api/*` 以及伺服端虛擬檔案系統介面 `/api/ai/vfs/*`、`/api/ai/bash` 與 `/api/ai/turns/*`。

## 最小接入範例

```js
const baseUrl = 'https://luker.example.com';

// 1. 透過 RFC 8414 自動探索端點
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

// 3. 依間隔輪詢直至核准、拒絕或過期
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
    console.log('已授權帳號:', body.handle, 'token_id:', body.token_id);
    break;
  }
  if (body.error === 'authorization_pending') continue;
  if (body.error === 'slow_down') {
    intervalMs = (body.interval ? body.interval * 1000 : intervalMs + 2000);
    continue;
  }
  throw new Error(`裝置授權終止 (${body.error}): ${body.error_description}`);
}
```

## 相關頁面

- [CLI 與 MCP 服務](/zh-TW/advanced/workbench/cli-and-mcp) —— 基於 `@funnycups/luker-cli` 的官方參考用戶端
- [後端外掛開發](/zh-TW/development/server-plugin) —— 伺服端領域服務與 `context.ai`
- [前端外掛開發](/zh-TW/development/frontend-plugin) —— 擴充清單技能宣告與 `VFS_MUTATED` 事件訂閱
