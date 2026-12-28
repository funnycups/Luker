# 驗證與安全

::: tip 驗證與安全的作用
透過 Basic Auth、多使用者帳號、自助註冊、GitHub 與 Discord OAuth、反向代理 SSO、IP 與主機白名單及使用者儲存配額保護 Luker 實例安全。
:::

::: quick

## 方案 A：單使用者快速開啟 Basic Auth 密碼保護 {#quick-single}

1. 開啟**使用者設定 → 管理面板 → 後端 → 設定 → 安全與存取 → HTTP Basic Auth**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，開啟**啟用 HTTP Basic Auth**，填寫 **Basic Auth 使用者名稱**與 **Basic Auth 密碼**後點擊**儲存**。
2. 無介面部署也可直接編輯 `config.yaml` 並儲存：

```yaml
basicAuthMode: true
basicAuthUser:
  username: admin
  password: replace-with-a-strong-password
```

3. 重新啟動 Luker：終端機執行先按 `Ctrl + C` 再重新執行 `luker` 或 `npm start`，Docker 執行 `docker compose restart`，桌面端完全結束後重新啟動。

## 方案 B：開啟多使用者帳戶體系與管理員登入 {#quick-multi}

1. 開啟**使用者設定 → 管理面板 → 後端 → 設定 → 安全與存取 → 帳號與工作階段**，開啟**啟用多使用者帳號**並點擊**儲存**，或在磁碟 `config.yaml` 中設定：

```yaml
enableUserAccounts: true
enableDiscreetLogin: false
```

2. 在 Luker 專案根目錄開啟終端機，Windows 按 `Win + R` 輸入 `powershell` 按 Enter 後 `cd` 進入專案目錄，執行以下命令為內建管理員 `default-user` 設定密碼：

```bash
node recover.js default-user replace-with-a-strong-password
```

確認終端機提示 `default-user` 密碼已更新。
3. 重新啟動 Luker，在瀏覽器存取 `http://localhost:8000`，使用 `default-user` 與剛設定的密碼登入。
4. 點擊**使用者設定 → 管理面板 → 使用者**建立其他使用者，詳見[使用者管理](/zh-TW/getting-started/deployment/admin-panel#user-management)；如需設定 GitHub / Discord OAuth 登入、自助註冊與單一使用者儲存配額，前往[驗證與配額](/zh-TW/getting-started/deployment/auth-and-quota)依步驟操作。

## 驗證效果 {#quick-verify}

1. 開啟瀏覽器的無痕或私密視窗存取 Luker 位址。
2. 確認介面彈出瀏覽器帳號密碼框或 Luker 登入頁，未輸入正確憑證前無法載入任何聊天資料。

:::

::: full

Luker 提供了多層次的存取控制和安全機制，從簡單的密碼保護到 OAuth 社交登入，再到儲存配額管理，滿足從個人使用到團隊共享的各種部署場景。

## Basic Auth 模式

最簡單的存取保護方式。在**使用者設定 → 管理面板 → 後端 → 設定 → 安全與存取 → HTTP Basic Auth**中視覺化開啟，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，或直接在 `config.yaml` 中設定：

```yaml
basicAuthMode: true
basicAuthUser:
  username: user
  password: password
```

適用於單一使用者場景，例如你在伺服器上部署了 Luker 並希望防止他人存取。

::: tip
Basic Auth 是 HTTP 層面的認證，瀏覽器會彈出原生的登入對話框。如果你需要更友善的登入介面和多使用者支援，請使用多使用者帳號系統。
:::

## 多使用者帳號系統

在**使用者設定 → 管理面板 → 後端 → 設定 → 安全與存取 → 帳號與工作階段**中開啟**啟用多使用者帳號**，或在 `config.yaml` 中啟用多使用者模式，使每位使用者擁有獨立的資料目錄和登入憑證：

```yaml
enableUserAccounts: true
```

### 建立和管理使用者

啟用多使用者模式後，管理員在**使用者設定 → 管理面板 → 使用者**中建立、編輯和刪除使用者帳號，詳見[使用者管理](/zh-TW/getting-started/deployment/admin-panel#user-management)。每位使用者的角色卡、聊天記錄與預設均儲存在獨立的子目錄中。

### 預設使用者

系統內建了一個名為 `default-user` 的預設使用者。如果你從單一使用者模式切換到多使用者模式，之前的資料會歸屬於這個預設使用者。

### 密碼重設

如果忘記了使用者密碼，可以透過命令列工具重設：

```bash
# 重設使用者密碼
node recover.js <使用者名稱> <新密碼>

# 例如重設 default-user 的密碼
node recover.js default-user myNewPassword

# 不提供密碼則清空密碼
node recover.js default-user
```

::: tip
此命令需要在 Luker 專案根目錄下執行，服務無需處於執行狀態。
:::

### 網頁端密碼復原

除了命令列工具，Luker 還支援透過網頁端發起密碼復原流程。使用者在登入頁面點擊「忘記密碼」後，系統會產生一個復原碼並**輸出在伺服器端主控台**中。管理員將復原碼告知使用者，使用者即可在網頁上完成密碼重設。

::: warning
復原碼僅在伺服器端主控台輸出，請確保只有受信任的管理員能夠檢視主控台日誌。
:::

### 隱蔽登入模式

在**管理面板 → 後端 → 設定 → 安全與存取 → 帳號與工作階段**中切換**隱密登入**並即時生效，或在 `config.yaml` 中設定：

```yaml
enableDiscreetLogin: true
```

啟用後，登入頁不再列出既有帳號，使用者手動輸入帳號與密碼，帳號名不會暴露給訪客。

## 自助註冊

登入頁面可以選擇性地展示「建立帳號」表單，讓訪客無需管理員介入即可自行註冊帳號。此功能**預設關閉**，可在**使用者設定 → 管理面板 → 後端 → 認證與限額 → 帳號註冊**中切換開關。

透過自助註冊建立的新帳號：

- 預設為非管理員角色
- 建立後立即可用（無需電子郵件驗證或審核流程）
- 繼承管理面板中設定的預設儲存配額

只有在啟用該功能後，登入頁面才會出現「還沒有帳號？建立一個」入口；功能關閉時，直接呼叫註冊介面同樣會被拒絕。

::: warning
自助註冊適用於可信任網路或邀請制部署。若 Luker 暴露在公網，建議改用 OAuth 或由管理員手動建立帳號，以便核驗新使用者身分。
:::

## GitHub OAuth 登入

Luker 支援透過 GitHub 帳號登入。使用者點擊登入後會被重新導向到 GitHub 授權頁面，授權完成後自動建立或關聯本機使用者帳號。

設定方式：在**使用者設定 → 管理面板 → 後端 → 認證與限額**中填寫 GitHub OAuth 憑證。OAuth 設定獨立保存在伺服端 `data/_storage` 目錄中，不寫入 `config.yaml`。

你需要先在 GitHub 上建立一個 OAuth App，將回呼地址設定為 `https://your-domain/api/users/oauth/callback/github`。

透過 OAuth 建立的帳號沒有本機密碼，密碼登入方式對這類帳號關閉，它們始終透過提供方登入。如果使用者（或管理員透過修改密碼流程）之後設定了本機密碼，兩種憑據均可使用：密碼登入會被接受，OAuth 登入也繼續有效。

## Discord OAuth 登入

Luker 同樣支援 Discord OAuth 登入，並提供更細緻的存取控制——可以校驗使用者是否為指定 Discord 伺服器的成員，以及是否擁有特定身分組（Role）。

同樣在**使用者設定 → 管理面板 → 後端 → 認證與限額**中填寫 Discord OAuth 憑證，並可設定允許的伺服器 ID 與必需的身分組 ID 限制存取權限。回呼位址為 `https://your-domain/api/users/oauth/callback/discord`。

這對於社群共享的 Luker 實例特別有用——只有你 Discord 伺服器中的特定成員才能登入使用。

::: tip
如果不需要 OAuth 登入，無需在管理面板中啟用 OAuth。Luker 仍然支援上述的 Basic Auth 和多使用者帳號認證方式。
:::

## SSO 單點登入

啟用多使用者帳號後，Luker 可以自動登入由反向代理完成認證的使用者。在**使用者設定 → 管理面板 → 後端 → 設定 → 原始 YAML**中編輯 `sso` 設定段，詳見[原始 YAML 編輯器](/zh-TW/getting-started/deployment/admin-panel#raw-yaml)，或直接修改磁碟 `config.yaml`：

```yaml
sso:
  autheliaAuth: true
  authentikAuth: false
  trustedProxies:
    - 127.0.0.1
    - ::1
```

- Authelia 透過 `Remote-User` 請求頭傳入使用者名稱。
- Authentik 透過 `X-Authentik-Username` 請求頭傳入使用者名稱。

請求頭的值必須與既有且已啟用帳號的 handle 一致，Luker 不會透過 SSO 建立帳號。`sso.trustedProxies` 列出允許傳入使用者身分的代理地址，來自其他地址的請求會忽略該請求頭。設為 `['*']` 會信任所有用戶端，僅在代理是唯一入口時使用。

## 儲存配額管理

在多使用者部署中，管理員可以為每個使用者設定儲存空間配額，防止個別使用者佔用過多磁碟空間：

- **配額上限** —— 使用者可使用的最大儲存空間

當使用者的儲存使用量超過配額時，相關的檔案上傳和儲存操作會被拒絕，直到使用者清理資料或管理員調整配額。

管理員在**使用者設定 → 管理面板 → 使用者**中為每位使用者單獨設定配額，並在**管理面板 → 後端 → 認證與限額**中設定新使用者預設配額。

## 白名單

Luker 預設啟用 IP 白名單模式，且 `listen` 預設為 `false`，區域網路裝置無法直接存取。可在**使用者設定 → 管理面板 → 後端 → 設定**中視覺化調整，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，或在 `config.yaml` 中設定：

1. **開啟監聽** —— 在**網路與代理 → 服務監聽**中開啟**監聽外部網路介面**，或在 `config.yaml` 中設定 `listen: true`：

```yaml
listen: true
```

2. **設定白名單** —— 在**安全與存取 → IP 白名單**的**允許的 IP 規則**中新增網段，或在開啟登入驗證後關閉**啟用 IP 白名單**：

```yaml
whitelistMode: true
whitelist:
- ::1
- 127.0.0.1
- 192.168.1.0/24  # 你的區域網路網段
```

此外，**設定 → 安全與存取 → Host 白名單**支援限制允許存取的 `Host` 請求標頭並記錄可疑主機標頭告警。

## 安全最佳實務

如果你需要將 Luker 暴露到公網，請務必做好以下安全防護：

1. **使用反向代理 + HTTPS** —— 透過 Nginx、Caddy 等反向代理提供 HTTPS 加密，防止資料在傳輸過程中被竊聽
2. **啟用登入機制** —— 開啟 Basic Auth 或多使用者帳號系統，防止未授權存取
3. **設定白名單** —— 如果只需要特定 IP 存取，保持白名單模式開啟
4. **保護設定檔與憑證儲存** —— `config.yaml` 包含 Basic Auth 密碼、代理網址憑證、資料庫連線字串與 TLS 私鑰通行片語等敏感資訊，`data/_storage` 存放 OAuth 金鑰，切勿提交到公開儲存庫
5. **定期更新** —— 及時更新 Luker 以取得最新的安全修復

::: warning
不要在沒有任何認證機制的情況下將 Luker 暴露到公網。即使是內網部署，也建議至少啟用 Basic Auth 保護。
:::

## 相關頁面

- [管理面板](/zh-TW/getting-started/deployment/admin-panel) —— 視覺化設定中心、原始 YAML 編輯器與使用者管理
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 完整的設定項說明
- [驗證與配額](/zh-TW/getting-started/deployment/auth-and-quota) —— GitHub / Discord OAuth 登入、自助註冊與使用者儲存配額設定指南

:::
