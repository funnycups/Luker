# 驗證與配額

::: tip 驗證與配額的作用
為多使用者 Luker 執行個體提供自助註冊、GitHub 與 Discord OAuth 登入及伺服器身分組校驗、依使用者分配的磁碟儲存配額以及伺服端日誌管理。
:::

## 第一步：開啟多使用者模式並以管理員登入

1. 開啟**使用者設定 → 管理面板 → 後端 → 設定 → 安全與存取 → 帳號與工作階段**，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，開啟**啟用多使用者帳號**並點擊**儲存**；也可在 `config.yaml` 中設定：

```yaml
enableUserAccounts: true
```

2. 若預設管理員 `default-user` 尚未設定密碼，在 Luker 根目錄終端機執行以下命令並重新啟動 Luker：

```bash
node recover.js default-user replace-with-a-strong-password
```

3. 使用 `default-user` 或其他管理員帳戶登入，開啟**使用者設定 → 管理面板 → 後端 → 認證與限額**。

## 第二步：設定登入驗證

### 自助註冊

在**認證與限額**中開啟**帳號註冊**開關，登入頁即顯示**建立帳戶**表單。透過自助註冊建立的帳戶預設為一般使用者，建立後立即可用並繼承預設儲存配額；關閉開關後註冊介面拒絕一切請求。

### GitHub OAuth 登入

1. 前往 [GitHub Developer Settings → OAuth Apps](https://github.com/settings/developers) 點擊 **New OAuth App**。
2. 將 **Authorization callback URL** 填寫為 `https://your-domain/api/users/oauth/callback/github`，Luker 依目前存取主機自動推導回呼位址。
3. 將產生的 **Client ID** 與 **Client Secret** 貼上到**管理面板 → 後端 → 認證與限額**的 GitHub 設定項中，開啟開關並儲存。
4. 可依需切換自動建立本機帳戶選項；關閉後僅允許既有本機帳號透過 GitHub 登入。

### Discord OAuth 登入

1. 前往 [Discord Developer Portal](https://discord.com/developers/applications) 建立應用並進入 **OAuth2** 頁面。
2. 新增回呼網址 `https://your-domain/api/users/oauth/callback/discord`。
3. 將 **Client ID** 與 **Client Secret** 貼上到**管理面板 → 後端 → 認證與限額**的 Discord 設定項中，依需填寫允許的伺服器 ID 與身分組 ID 實現社群准入控制，儲存生效。

開啟 OAuth 同時保留使用者名稱與密碼登入方式。OAuth 密鑰屬於敏感憑證，請限制伺服端資料目錄的存取權限。

## 第三步：設定使用者儲存配額

1. 在**認證與限額**中填寫預設單一使用者儲存配額如 `500 MB` 或 `2 GB` 並儲存，新建立帳戶自動繼承該上限。
2. 在**管理面板 → 使用者**的清單中可隨時調整單一帳戶的儲存配額，詳見[使用者管理](/zh-TW/getting-started/deployment/admin-panel#user-management)，新限額立即生效。

- 配額統計該使用者上傳與儲存的全部檔案佔用空間。
- 達到上限後新寫入會被拒絕，既有資料保持完整。
- 模型 token 消耗由[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)單獨記錄，與磁碟儲存配額相互獨立。

## 第四步：驗證並檢視伺服端日誌

1. 在瀏覽器私密視窗開啟 Luker 登入頁，確認已啟用的**建立帳戶**、**GitHub** 或 **Discord** 登入按鈕正常顯示。
2. 登入一般使用者後開啟[儲存審查](/zh-TW/operations/sync/storage-inspector)，核對頂部儲存配額條與所設上限一致。
3. 管理員可在[日誌系統](/zh-TW/operations/diagnostics/logging)中檢視並匯出伺服端啟動、請求與錯誤日誌；對外分享前請先檢查並去除敏感金鑰。

## 相關頁面

- [管理面板](/zh-TW/getting-started/deployment/admin-panel) —— 視覺化設定中心、原始 YAML 編輯器與使用者管理
- [驗證與安全](/zh-TW/getting-started/deployment/authentication) —— Basic Auth、多使用者、密碼重設與 SSO
- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 監聽位址、HTTPS 與帳戶設定
- [日誌系統](/zh-TW/operations/diagnostics/logging) —— 檢視與匯出前端與伺服端日誌
- [請求檢查器](/zh-TW/operations/diagnostics/request-inspector) —— token 消耗記錄
