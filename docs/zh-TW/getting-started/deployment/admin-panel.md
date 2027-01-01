# 管理面板

::: tip 管理面板的作用
在瀏覽器中修改伺服端設定、編輯 `config.yaml`、管理自動備份與空間清理、切換儲存後端、安裝伺服端外掛，以及管理多使用者帳號、第三方登入、儲存配額與全站公告。
:::

::: quick

## 第一步：開啟管理面板 {#quick-open}

1. 點擊頂列**使用者設定**，再點擊**管理面板**。
2. 在面板頂部點擊**後端**。

單使用者模式直接可用，無需額外設定；多使用者模式需使用管理員帳號登入。

![管理面板中的後端管理清單，展示認證與限額、公告、儲存管理、備份設定、伺服端外掛、設定與儲存後端](/images/admin-panel/01-admin-server-menu.png)

## 第二步：搜尋並修改設定項 {#quick-config}

1. 點擊**設定**進入視覺化設定頁。
2. 在頂部搜尋框中輸入關鍵詞，例如 `代理`、`區域網路`、`連接埠` 或 `白名單`，點擊搜尋結果跳轉至對應設定項，或直接點擊下方分類卡片瀏覽。
3. 完成修改後，點擊右下角**儲存**。

![視覺化設定中心總覽，展示搜尋欄、原始 YAML 入口與設定分類卡片](/images/admin-panel/02-config-center-hub.png)

## 第三步：依標示判斷是否重啟 {#quick-restart}

- 無特殊標示的設定項在儲存後立即生效。
- 標題旁標註**需要重啟**的設定項在儲存後會於頁面頂部顯示待重啟提示列。結束並重新啟動 Luker，或在終端機與 Docker 中重啟服務即可生效。

![網路與代理設定頁，展示展開的待重啟橫幅、需要重啟徽章與視覺化開關](/images/admin-panel/03-config-section-pending.png)

## 後端選單常用入口 {#quick-other}

- **管理自動備份與清理舊備份**：點擊**備份設定**。
- **切換為 SQLite、MySQL 或 PostgreSQL 儲存**：點擊**儲存後端**。
- **透過 Git 連結安裝伺服端外掛**：點擊**伺服端外掛**。
- **直接編輯完整 `config.yaml` 原文**：進入**設定**後點擊右上角**原始 YAML**。

## 驗證效果 {#quick-verify}

點擊**儲存**後頁面底部顯示儲存成功提示。涉及重啟的設定項在重啟 Luker 後，頂部待重啟提示列消失。

:::

::: full

管理面板位於統一**帳號**視窗的**使用者管理**側欄下，可透過**使用者設定 → 管理面板**或**使用者設定 → 帳號 → 使用者管理**進入。

單使用者模式下本機使用者預設具備管理員權限，可直接開啟管理面板；多使用者模式下僅管理員帳號可見。頂部分段分頁用於在**使用者**與**後端**兩個檢視間切換。

![管理面板中的後端管理清單，展示認證與限額、公告、儲存管理、備份設定、伺服端外掛、設定與儲存後端](/images/admin-panel/01-admin-server-menu.png)

## 視覺化設定中心 {#visual-config-center}

開啟**使用者設定 → 管理面板 → 後端 → 設定**，透過帶輸入驗證的視覺化表單管理常用 `config.yaml` 設定項。

![視覺化設定中心總覽，展示搜尋欄、原始 YAML 入口與設定分類卡片](/images/admin-panel/02-config-center-hub.png)

### 跨分類搜尋與隱藏項引導

在 <strong>搜尋設定或 config.yaml 鍵名……</strong> 輸入框中鍵入中文名稱、關鍵詞或 `config.yaml` 點分鍵名，點擊命中項即可直達對應控制項。

若目標設定項因上級開關關閉而處於隱藏狀態，例如**啟用出站代理**處於關閉狀態時搜尋 `requestProxy.url`，點擊搜尋結果會自動捲動並高亮該上級開關，並在下方顯示提示列說明開啟後即可設定目標項。

### 匯入與資源

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **匯入網域白名單**<br>`whitelistImportDomains` | 即時 | 允許透過 URL 匯入角色卡、預設與資源的網域清單。支援直接貼上裸網域或完整 `http://`、`https://` 連結並自動擷取主機名稱，拒絕帶連接埠號或帳密憑證的輸入；支援逗號或換行批次新增。預設 `cdn.discordapp.com`、`files.catbox.moe`、`raw.githubusercontent.com`。 |
| **允許下載分詞器**<br>`enableDownloadableTokenizers` | 即時 | 本機計算 Token 時依需求下載對應模型的分詞器檔案。預設 `true`。 |
| **允許暴露 API 金鑰**<br>`allowKeysExposure` | 即時 | 允許伺服端介面將已儲存 API 金鑰以明文回傳給已驗證用戶端與擴充功能。預設 `false`。 |
| **略過預設內容檢查**<br>`skipContentCheck` | 需重啟 | 啟動時略過補齊缺失的預設內容檔案。預設 `false`。 |

::: tip 匯入外部連結時直接核准網域
管理員透過外部 URL 匯入角色卡或資源時，若目標網域或重新導向目標不在 `whitelistImportDomains` 中，介面會彈出核准對話方塊，提供**僅此次允許**與**永久允許**選項。選擇**永久允許**會直接將該網域追加到 `config.yaml` 並立即熱載入生效。未加密的 `http://` 連結會額外顯示傳輸風險警告；若 `whitelistImportDomains` 正受環境變數控制，**永久允許**會停用，僅保留**僅此次允許**。
:::

### 網路與代理

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **啟用出站代理**<br>`requestProxy.enabled` | 需重啟 | 將伺服端發出的 HTTP 與 API 請求透過代理轉發。預設 `false`。 |
| **代理網址**<br>`requestProxy.url` | 需重啟 | 開啟出站代理後顯示。密碼遮罩輸入，支援 `http`、`https`、`socks`、`socks4`、`socks4a`、`socks5`、`socks5h` 及 `pac+http(s)/file/data/ftp`。預設 `socks5://username:password@example.com:1080`。 |
| **代理繞過清單**<br>`requestProxy.bypass` | 需重啟 | 開啟出站代理後顯示。不經過代理的主機名稱、IP 或萬用字元。預設 `localhost`、`127.0.0.1`。 |
| **監聽外部網路介面**<br>`listen` | 需重啟 | 允許區域網路或外部網路存取，關閉時僅監聽本機環回位址。預設 `false`。 |
| **伺服器連接埠**<br>`port` | 需重啟 | HTTP 服務監聽連接埠，範圍 `1` 至 `65535`。預設 `8000`。 |
| **IPv4 通訊協定**<br>`protocol.ipv4` | 需重啟 | 可選**啟用**、**停用**或**自動**；IPv4 與 IPv6 至少保留一項啟用或自動。預設 `true`。 |
| **IPv6 通訊協定**<br>`protocol.ipv6` | 需重啟 | 可選**啟用**、**停用**或**自動**；IPv4 與 IPv6 至少保留一項啟用或自動。預設 `false`。 |
| **IPv4 監聽位址**<br>`listenAddress.ipv4` | 需重啟 | 開啟外部監聽且未停用 IPv4 時顯示。預設 `0.0.0.0`。 |
| **IPv6 監聽位址**<br>`listenAddress.ipv6` | 需重啟 | 開啟外部監聽且未停用 IPv6 時顯示。預設 `[::]`。 |
| **啟動時開啟瀏覽器**<br>`browserLaunch.enabled` | 需重啟 | 伺服端啟動後自動在瀏覽器開啟介面。預設 `true`。 |
| **瀏覽器選擇**<br>`browserLaunch.browser` | 需重啟 | 開啟自動開啟瀏覽器後顯示，可選系統預設、`Chrome`、`Firefox`、`Edge`。預設 `default`。 |
| **瀏覽器啟動主機名稱**<br>`browserLaunch.hostname` | 需重啟 | 開啟自動開啟瀏覽器後顯示，填 `auto` 自動偵測或指定主機名稱。預設 `auto`。 |
| **瀏覽器啟動連接埠**<br>`browserLaunch.port` | 需重啟 | 開啟自動開啟瀏覽器後顯示，可選跟隨伺服器連接埠 `-1` 或自訂 `1` 至 `65535`。預設 `-1`。 |
| **啟動 URL 避免使用 localhost**<br>`browserLaunch.avoidLocalhost` | 需重啟 | 開啟自動開啟瀏覽器後顯示，自動開啟時改用 `127.0.0.1`。預設 `false`。 |
| **信任 X-Real-IP 標頭**<br>`forwardedHeaders.xRealIp` | 即時 | 從反向代理的 `X-Real-IP` 標頭讀取用戶端真實 IP。預設 `true`。 |
| **信任 X-Forwarded-For 標頭**<br>`forwardedHeaders.xForwardedFor` | 即時 | 從 `X-Forwarded-For` 標頭讀取用戶端真實 IP。預設 `true`。 |
| **信任 CF-Connecting-IP 標頭**<br>`forwardedHeaders.cfConnectingIp` | 即時 | 從 Cloudflare 的 `CF-Connecting-IP` 標頭讀取用戶端真實 IP。預設 `false`。 |
| **僅信任代理轉送標頭**<br>`forwardedHeaders.requireTrustedProxy` | 即時 | 僅當連線來自**受信任代理**時才讀取上述轉發標頭。預設 `true`。 |
| **受信任代理**<br>`forwardedHeaders.trustedProxies` | 即時 | 允許提供轉發標頭的代理 IP、CIDR 網段或萬用字元 `*`。預設 `::1`、`127.0.0.1`。 |

### 安全與存取

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **啟用多使用者帳號**<br>`enableUserAccounts` | 需重啟 | 開啟獨立登入帳號體系，每位使用者擁有獨立的 `<dataRoot>/<handle>/` 目錄與角色。預設 `false`。 |
| **隱密登入**<br>`enableDiscreetLogin` | 即時 | 開啟多使用者帳號後顯示；隱藏登入頁帳號清單，需手動輸入帳號識別。預設 `false`。 |
| **工作階段逾時時間**<br>`sessionTimeout` | 需重啟 | 可選永不過期 `-1`、關閉瀏覽器即過期 `0` 或自訂正整數秒數，輸入框下方即時換算為小時與分鐘。預設 `-1`。 |
| **啟用 IP 白名單**<br>`whitelistMode` | 需重啟 | 僅放行命中**允許的 IP 規則**的用戶端連線。預設 `true`。 |
| **允許的 IP 規則**<br>`whitelist` | 需重啟 | 開啟 IP 白名單後顯示。支援單 IP、CIDR 網段如 `192.168.0.0/16`、區間與萬用字元，可批次貼上新增。預設 `::1`、`127.0.0.1`。 |
| **按白名單驗證轉發 IP**<br>`enableForwardedWhitelist` | 需重啟 | 開啟 IP 白名單後顯示；使用受信任代理轉發的用戶端 IP 進行白名單比對。預設 `true`。 |
| **允許 Docker 橋接主機**<br>`whitelistDockerHosts` | 需重啟 | 開啟 IP 白名單後顯示；自動放行私有 Docker 橋接主機位址。預設 `true`。 |
| **啟用 HTTP Basic Auth**<br>`basicAuthMode` | 需重啟 | 開啟瀏覽器原生 HTTP 基礎驗證彈窗。預設 `false`。 |
| **按使用者獨立 Basic Auth**<br>`perUserBasicAuth` | 需重啟 | 同時開啟 Basic Auth 與多使用者帳號後顯示；驗證各 Luker 使用者的帳號識別與密碼。預設 `false`。 |
| **Basic Auth 使用者名稱**<br>`basicAuthUser.username` | 即時 | 開啟 Basic Auth 且未啟用按使用者模式時顯示。預設 `user`。 |
| **Basic Auth 密碼**<br>`basicAuthUser.password` | 即時 | 開啟 Basic Auth 且未啟用按使用者模式時顯示，支援遮罩切換。預設 `password`。 |
| **強制驗證 Host 標頭白名單**<br>`hostWhitelist.enabled` | 需重啟 | 拒絕 `Host` 請求標頭不在允許清單中的請求，防禦 DNS 重綁定攻擊。預設 `false`。 |
| **偵測可疑 Host 標頭**<br>`hostWhitelist.scan` | 需重啟 | 即使關閉強制攔截，也在日誌中記錄異常 `Host` 請求標頭告警。預設 `true`。 |
| **允許的 Host 規則**<br>`hostWhitelist.hosts` | 需重啟 | 開啟強制驗證或偵測後顯示。填裸網域如 `luker.example.com` 或前導點子域萬用字元如 `.example.com`，不含協定、連接埠與路徑。預設 `[]`。 |
| **攔截私有出站位址**<br>`privateAddressWhitelist.mode` | 需重啟 | SSRF 防護開關：可選**自動**、**啟用**或**停用**；自動模式在開啟外部監聽或多使用者帳號時啟用攔截。預設 `auto`。 |
| **允許無法解析的主機名稱**<br>`privateAddressWhitelist.allowUnresolvedHosts` | 需重啟 | 未停用私有出站防護時顯示；DNS 解析失敗時是否放行出站請求。預設 `false`。 |
| **允許的私有 IP 範圍**<br>`privateAddressWhitelist.allowedRanges` | 需重啟 | 未停用私有出站防護時顯示。需連線區域網路或內網組網中的本機模型服務時在此放行對應網段。預設 `127.0.0.0/8`、`::1/128`。 |
| **允許非管理員使用私有同步目標**<br>`sync.allowPrivateAddressesForUsers` | 即時 | 放行多使用者環境下的非管理員帳號向私有網路位址發起區域網路或 S3 同步。預設 `false`。 |

### 擴充功能與外掛

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **啟用 UI 擴充功能**<br>`extensions.enabled` | 即時 | 載入瀏覽器端 UI 擴充功能，儲存後重新整理頁面生效。預設 `true`。 |
| **自動更新 UI 擴充功能**<br>`extensions.autoUpdate` | 即時 | 啟用 UI 擴充功能後顯示，自動檢查並更新已安裝的 UI 擴充功能。預設 `true`。 |
| **自動下載擴充功能模型**<br>`extensions.models.autoDownload` | 即時 | 允許擴充功能從 HuggingFace 自動下載所需 ONNX 模型檔案。預設 `true`。 |
| **啟用伺服端外掛**<br>`enableServerPlugins` | 需重啟 | 啟動時載入後端 Node.js 外掛；外掛擁有伺服端完整權限，僅安裝可信任來源。預設 `false`。 |
| **自動更新伺服端外掛**<br>`enableServerPluginsAutoUpdate` | 需重啟 | 啟用伺服端外掛後顯示，啟動時自動拉取 Git 外掛更新。預設 `true`。 |
| **Git 後端**<br>`git.backend` | 即時 | 可選**自動**、**系統 git** 或**內建 git**；自動模式優先使用系統 Git，不可用時使用內建實作。預設 `auto`。 |
| **停用更新檢查**<br>`disableUpdateCheck` | 即時 | 關閉啟動與前端新版本檢查，適用於 Nix 或系統套件管理器託管環境。預設 `false`。 |

### AI 提供商

此處設定伺服端層級的預設參數；當[API 連線](/zh-TW/core/connections)中存在對應單設定檔選項時，連線設定檔內的設定優先。

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **Claude 系統提示詞快取**<br>`claude.enableSystemPromptCache` | 即時 | 為受支援的 Claude 請求快取系統提示詞前綴。預設 `false`。 |
| **Claude 延長快取 TTL**<br>`claude.extendedTTL` | 即時 | 使用 1 小時提示詞快取存活時間替代預設 5 分鐘。預設 `false`。 |
| **Claude 歷史快取深度**<br>`claude.cachingAtDepth` | 即時 | 開關加非負整數深度，`-1` 為停用，`0` 及以上表示從歷史末尾計數的斷點深度。預設 `-1`。 |
| **Claude 自適應思考**<br>`claude.enableAdaptiveThinking` | 即時 | 為受支援的 Claude 模型開啟自適應思考模式。預設 `false`。 |
| **Gemini API 版本**<br>`gemini.apiVersion` | 即時 | 可選 `v1beta` 或 `v1alpha`。預設 `v1beta`。 |
| **Gemini 思考簽章**<br>`gemini.thoughtSignatures` | 即時 | 轉換受支援的 Gemini 請求時附帶思考簽章權杖。預設 `true`。 |
| **Gemini 系統提示詞快取**<br>`gemini.enableSystemPromptCache` | 即時 | 為經由 OpenRouter 的 Gemini 請求快取系統提示詞前綴。預設 `false`。 |
| **Gemini 歷史斷點快取**<br>`gemini.enableHistoryCache` | 即時 | 為經由 OpenRouter 的 Gemini 請求開啟歷史快取斷點。預設 `false`。 |
| **Gemini 不快取最近輪次**<br>`gemini.cacheKeepRecentTurns` | 即時 | 開啟 Gemini 歷史斷點快取後顯示，正整數。預設 `2`。 |
| **Gemini 圖像人物策略**<br>`gemini.image.personGeneration` | 即時 | 可選 API 預設空值、`allow_adult`、`allow_all` 或 `dont_allow`。預設 `allow_adult`。 |
| **Ollama 模型保活**<br>`ollama.keepAlive` | 即時 | 可選常駐記憶體 `-1`、請求後立即卸載 `0` 或自訂秒數。預設 `-1`。 |
| **Ollama 批次大小**<br>`ollama.batchSize` | 即時 | 可選模型預設 `-1` 或自訂正整數 `num_batch`，通常取 2 的冪次。預設 `-1`。 |
| **隨機化 OpenAI 使用者 ID**<br>`openai.randomizeUserId` | 即時 | 向 OpenAI 請求傳送隨機化使用者識別。預設 `false`。 |
| **OpenAI 圖片描述系統提示詞**<br>`openai.captionSystemPrompt` | 即時 | 追加在 OpenAI 圖像描述請求開頭的系統提示詞。預設 `""`。 |
| **Mistral 助手前綴**<br>`mistral.enablePrefix` | 即時 | 為 Mistral 請求末尾的助手訊息啟用前綴預填。預設 `false`。 |
| **NanoGPT 直連 API 主機**<br>`nanogpt.useDirectApi` | 需重啟 | 改用 `api.nano-gpt.com` 以支援更大請求與更長推論；純 IPv6 環境請保持關閉。預設 `false`。 |
| **DeepL 語氣正式度**<br>`deepl.formality` | 即時 | 可選 `default`、`more`、`less`、`prefer_more`、`prefer_less`。預設 `default`。 |
| **提示詞佔位文字**<br>`promptPlaceholder` | 即時 | 嚴格提示詞後處理要求首則訊息為使用者身分時插入的佔位文字。預設 `[Start a new chat]`。 |

### 媒體、效能與日誌

| 介面名稱與鍵名 | 生效方式 | 說明與預設值 |
| --- | --- | --- |
| **單一檔案上傳大小上限**<br>`uploads.maxFileSizeMb` | 需重啟 | 單一上傳檔案體積上限，單位 MB，`0` 表示不限制。預設 `500`。 |
| **啟用縮圖**<br>`thumbnails.enabled` | 即時 | 為頭像與媒體預覽產生縮放縮圖。預設 `true`。 |
| **縮圖格式**<br>`thumbnails.format` | 即時 | 啟用縮圖後顯示，可選 `WebP`、`JPG` 或 `PNG`，僅影響新產生的縮圖。預設 `webp`。 |
| **縮圖品質**<br>`thumbnails.quality` | 即時 | 啟用縮圖且格式為 `WebP` 或 `JPG` 時顯示，範圍 `1` 至 `100`。預設 `95`。 |
| **延遲載入角色**<br>`performance.lazyLoadCharacters` | 需重啟 | 延遲載入角色卡詳情以提升大型角色庫載入速度。預設 `true`。 |
| **記憶體快取容量**<br>`performance.memoryCacheCapacity` | 需重啟 | 填 `auto` 隨程序記憶體上限自動縮放、指定位元組大小如 `100mb` 或 `0` 停用。預設 `auto`。 |
| **啟用磁碟快取**<br>`performance.useDiskCache` | 需重啟 | 跨重啟快取已解析的角色卡中繼資料。預設 `true`。 |
| **打包前端資源**<br>`performance.bundleFrontend` | 需重啟 | 服務啟動時啟用帶內容雜湊的前端打包靜態資源。預設 `true`。 |
| **啟用請求壓縮**<br>`performance.requestCompression.enabled` | 即時 | 用戶端向伺服端傳送大體積請求主體時啟用 gzip 壓縮，儲存後立即同步到目前工作階段。預設 `false`。 |
| **最小酬載大小**<br>`performance.requestCompression.minPayloadSize` | 即時 | 啟用請求壓縮後顯示，如 `256kb` 或 `0` 壓縮全部請求。預設 `256kb`。 |
| **最大酬載大小**<br>`performance.requestCompression.maxPayloadSize` | 即時 | 啟用請求壓縮後顯示，如 `8mb` 或 `0` 不限上限。預設 `8mb`。 |
| **壓縮逾時時間**<br>`performance.requestCompression.timeout` | 即時 | 啟用請求壓縮後顯示，單位毫秒。預設 `4000`。 |
| **啟用存取日誌**<br>`logging.enableAccessLog` | 需重啟 | 將 HTTP 請求寫入 `access.log` 與伺服端主控台。預設 `true`。 |
| **最低日誌層級**<br>`logging.minLogLevel` | 即時 | 可選 `DEBUG` 對應 `0`、`INFO` 對應 `1`、`WARN` 對應 `2`、`ERROR` 對應 `3`。預設 `0`。 |

## 即時生效、重啟追蹤、安全驗證與覆寫優先級 {#live-vs-restart}

![網路與代理設定頁，展示展開的待重啟橫幅、需要重啟徽章與視覺化開關](/images/admin-panel/03-config-section-pending.png)

### 即時生效與待重啟追蹤

- **即時生效項**儲存後立即完成記憶體熱重載。
- **需要重啟項**標題旁帶有**需要重啟**徽章。儲存後，Luker 將磁碟上的 `config.yaml` 與程序啟動快照比對：
  - 對應欄位下方展示 `執行中: <舊值> → 重啟後: <新值>`，敏感欄位顯示已儲存待重啟提示而不回顯明文。
  - **設定**首頁與各分類頁頂部展示可展開的待重啟橫幅，彙總全部待重啟項目與各平台重啟說明。
  - **後端 → 設定**選單列與對應分類卡片右上角顯示待重啟計數徽標，重新整理頁面後繼續保留，直至重啟後歸零。
  - 將某項改回目前執行值並儲存後，對應的待重啟提示與計數自動消失。

### 無損寫回與未儲存提醒

結構化表單提交時僅寫入發生變動的鍵，完整保留 `config.yaml` 原有註解、縮排順序與未託管區塊。離開存在未儲存變動的分類頁或**原始 YAML** 編輯頁時，視窗會彈出確認提示防止誤失編輯內容。

### 啟動安全驗證規則

視覺化表單與**原始 YAML** 儲存前均執行啟動安全檢查，攔截會導致下次啟動直接結束的兩類危險組合：

1. **外部監聽但零防護**：`listen` 為 `true`，同時 `whitelistMode`、`basicAuthMode`、`enableUserAccounts` 與 `securityOverride` 均為 `false`。
2. **同時關閉雙協定**：`protocol.ipv4` 與 `protocol.ipv6` 均為 `false`。

::: tip 從 IP 白名單切換至登入驗證的操作順序
當 `listen` 已開啟、準備關閉 `whitelistMode` 改用 Basic Auth 或多使用者模式時，請先在**安全與存取**中開啟**啟用 HTTP Basic Auth** 或**啟用多使用者帳號**，再關閉**啟用 IP 白名單**，或在同一次儲存中同時完成兩項調整。
:::

### 環境變數與啟動參數覆寫優先級

設定讀取優先級由高到低依序為：

1. **命令列啟動參數**，例如 `--port=9000`、`--listen`、`--basicAuthMode`
2. **`LUKER_*` 環境變數**，同時接受緊湊拼寫與底線分詞，例如 `LUKER_DISABLEUPDATECHECK` 與 `LUKER_DISABLE_UPDATE_CHECK`
3. **`SILLYTAVERN_*` 環境變數**，同樣接受緊湊拼寫與底線分詞，例如 `SILLYTAVERN_PORT`
4. **磁碟 `config.yaml`**

視覺化表單始終編輯磁碟上的 `config.yaml`。若某項正被環境變數或啟動參數覆寫，對應欄位下方會標明覆寫來源並隱藏敏感值；移除外部覆寫並重啟後，磁碟值方會生效。

## 原始 YAML 編輯器 {#raw-yaml}

點擊**設定**頁面右上角的**原始 YAML**，即可在內建程式碼編輯器中直接修改完整 `config.yaml`，支援語法突顯、搜尋取代、程式碼摺疊、`Ctrl/Cmd + S` 快捷儲存與介面主題同步。

![原始 YAML 編輯器，展示檔案路徑、YAML 語法突顯、重新載入與儲存按鈕](/images/admin-panel/04-config-raw-yaml.png)

### 適合透過原始 YAML 編輯的進階設定

| 設定段或鍵名 | 用途 | 生效方式 |
| --- | --- | --- |
| `dataRoot`、`serverPluginsPath`、`globalExtensionsPath` | 使用者資料根目錄、伺服端外掛目錄與全域第三方擴充目錄。 | 需重啟 |
| `ssl.enabled`、`ssl.certPath`、`ssl.keyPath`、`ssl.keyPassphrase` | 伺服端直出 HTTPS 憑證與私鑰設定。 | 需重啟 |
| `enableCorsProxy`、`cors.*` | CORS 代理端點與全域跨來源、方法及請求標頭策略。 | 需重啟 |
| `sso.autheliaAuth`、`sso.authentikAuth`、`sso.trustedProxies` | Authelia 與 Authentik 反向代理單點登入。 | 需重啟 |
| `rateLimiting.*` | `preferRealIpHeader` 以及 Basic Auth、登入、密碼復原與重設的失敗限流次數。 | 需重啟 |
| `requestInspector.*` | 請求記錄保留時長 `ttlMs`、清掃間隔 `cleanupIntervalMs` 與堆積記憶體預算 `byteBudgetBytes`。 | 需重啟 |
| `storage.acquireTimeoutMs`、`storage.failFast`、`storage.retries.transient` | MySQL 與 PostgreSQL 連線池取得逾時、啟動探活快速失敗與瞬態重試次數。 | 需重啟 |
| `thumbnails.dimensions`、`thumbnails.imageVariants` | 各類縮圖尺寸上限與靜態圖按需 WebP 縮放參數。 | 需重啟 / 即時 |
| `cacheBuster.enabled`、`cacheBuster.userAgentPattern` | 首次載入或上傳圖片時清理瀏覽器快取，需本機或 HTTPS 存取。 | 需重啟 |
| `requestOverrides` | 針對 KoboldAI 與文字補全介面的依主機自訂請求標頭。 | 即時 |
| `dnsPreferIPv6`、`heartbeatInterval`、`enableKeepAlive`、`generationAckGraceMs` | DNS 優先 IPv6、Docker 健康檢查心跳間隔、HTTP Keep-Alive 與生成確認寬限期。 | 需重啟 |
| `disableCsrfProtection`、`securityOverride` | 僅限本機排障的安全繞過開關，公網環境嚴禁啟用。 | 需重啟 |

儲存前自動執行 YAML 語法與啟動安全驗證，儲存後熱重載設定快取並同步更新視覺化設定中心的欄位與待重啟狀態。點擊**重新載入**可捨棄未儲存修改並重新讀取磁碟檔案。

## 備份設定 {#backup-settings}

開啟**使用者設定 → 管理面板 → 後端 → 備份設定**，或在**使用者設定 → 帳號 → 備份**頂部點擊**備份設定**進入。

![備份設定頁面，展示保留數量、清理舊備份、自動聊天備份與完整資料備份開關](/images/admin-panel/05-backup-settings.png)

| 介面選項與鍵名 | 預設值 | 說明 |
| --- | --- | --- |
| **每個聊天與設定檔案保留的備份數**<br>`backups.common.numberOfBackups` | `50` | 每個聊天與設定檔案在磁碟保留的備份上限，非負整數。 |
| **啟用自動聊天備份**<br>`backups.chat.enabled` | `true` | 控制自動聊天備份總開關。 |
| **不限聊天備份總數** / **每位使用者最多保留的聊天備份總數**<br>`backups.chat.maxTotalBackups` | `-1` | 單使用者聊天備份總量上限，`-1` 表示不限制，也可指定非負整數。 |
| **備份節流間隔**<br>`backups.chat.throttleInterval` | `600000` ms | 單使用者兩次自動聊天備份之間的最小間隔毫秒數。 |
| **儲存聊天前驗證檔案完整性**<br>`backups.chat.checkIntegrity` | `true` | 寫入聊天前驗證檔案完整性以防並行損壞。 |
| **允許使用者下載完整資料備份**<br>`backups.allowFullDataBackup` | `true` | 控制一般使用者是否可在**帳號 → 備份**下載完整資料 ZIP。 |

儲存後無損寫回 `config.yaml` 並立即作用於後續備份。

### 立即清理磁碟上的舊備份

調低保留數量預設僅影響後續新備份，如需立刻回收磁碟空間：

1. 修改保留上限並先點擊**儲存**，未儲存變動時禁止直接執行清理。
2. 點擊**清理舊備份**。
3. 核對彈窗中的試算結果，包括跨全部使用者將被刪除的檔案總數與預計釋放空間，確認後點擊**清理**。

## 儲存後端 {#storage-backend}

開啟**使用者設定 → 管理面板 → 後端 → 儲存後端**，可檢視**目前模式**、唯讀狀態與上次遷移時間，並在以下儲存引擎間一鍵遷移：

| 後端模式 | 資料存放方式 | 適用情境 |
| --- | --- | --- |
| **檔案系統** `fs` | 每個聊天、預設與世界書對應 `<dataRoot>/<handle>/` 下的獨立檔案 | 預設單使用者模式，最便於直接檢視檔案。 |
| **SQLite** `sqlite` | 每位使用者一個 `<dataRoot>/<handle>/luker-storage.sqlite` 檔案 | 單檔案交易式儲存，無需單獨維護資料庫服務。 |
| **MySQL** `mysql` | 全部使用者共用一個 MySQL 8.0+ 資料庫，依帳號識別隔離 | 已部署 MySQL 的多使用者執行個體。 |
| **PostgreSQL** `postgres` | 全部使用者共用一個 PostgreSQL 14+ 資料庫，依帳號識別隔離 | 已部署 PostgreSQL 的多使用者執行個體。 |

無論選用哪種儲存後端，二進位媒體與資源檔案如頭像、角色卡 PNG、背景圖、附件、向量索引與擴充功能均保留在磁碟中；遷入資料庫的為聊天記錄、設定、預設、世界書、群組、統計與命名文件等結構化資料。

選擇 **MySQL** 或 **PostgreSQL** 時填入資料庫連線 **URL** 與選填**連線池大小**，留空則沿用 `config.yaml` 中的既有設定。點擊**立即遷移**後，伺服端進入唯讀狀態並即時展示逐使用者階段與項目計數，同時在 `<dataRoot>/_storage-migrations/` 保留永久遷移前快照，完成後自動切換執行引擎並將新模式寫入 `config.yaml`。若中途失敗，回到本頁可直接重試（會重新複製所有使用者），或點擊**重設遷移狀態**重新開始。

## 後端其餘管理頁 {#server-tools}

| 頁面 | 能力與操作說明 |
| --- | --- |
| **系統概覽** | 檢視 Node.js 版本、作業系統平台、執行時間、伺服器時間，彙總使用者數、啟用數、管理員數、設密使用者數、總儲存佔用、超配額使用者數與預設配額，並展示可點擊跳轉的逐使用者儲存配額進度列。 |
| **安全狀態** | 集中巡檢**無密碼管理員**、**已停用的管理員**與**已停用使用者**，點擊任意帳號標籤直接進入該使用者詳情頁。 |
| **認證與限額** | 設定新使用者預設儲存配額、登入頁自助註冊開關、GitHub OAuth 與 Discord OAuth 憑證及伺服器身分組驗證，詳見[驗證與配額](/zh-TW/getting-started/deployment/auth-and-quota)。 |
| **公告** | 新增、編輯、即時預覽 Markdown 內容與刪除**資訊**、**警告**、**嚴重**級別的全站公告，詳見[公告](/zh-TW/getting-started/deployment/announcements)。 |
| **儲存管理** | 依單一使用者或**全部使用者**彙總審查伺服端磁碟佔用，詳見[儲存審查](/zh-TW/operations/sync/storage-inspector)。 |
| **伺服端外掛** | 檢視外掛安裝路徑與目錄數，透過 Git 位址安裝、更新、移除外掛並一鍵安裝缺失 npm 依賴。當外掛功能關閉時，頂部警告橫幅自帶**設定**按鈕直達**設定**頁中的 `enableServerPlugins` 開關，詳見[伺服端外掛](/zh-TW/getting-started/deployment/server-plugins)。 |

## 使用者管理 {#user-management}

在**使用者設定 → 管理面板**頂部切換至**使用者**分頁：

- **檢索與篩選**：依顯示名稱或帳號識別搜尋，依**全部**、**啟用**、**停用**、**管理員**篩選清單。
- **建立使用者**：點擊**新使用者**建立帳號；帳號識別僅允許小寫字母、數字與連字號 `a-z`、`0-9`、`-`，輸入顯示名稱時自動產生建議識別。
- **單一使用者詳情維護**：
  - 上傳裁切或移除自訂頭像。
  - 切換**啟用**與**管理員**開關，停用或降級前彈出二次確認。
  - 修改顯示名稱、重設或清空密碼、將**儲存配額**設為跟隨**預設**或自訂 MB 上限。
  - 點擊**備份、還原與遷移**開啟僅針對該使用者資料的資料視窗。
  - 點擊**刪除使用者**後輸入完整帳號識別確認刪除，支援勾選同時清除磁碟上的 `<dataRoot>/<handle>/` 目錄；禁止刪除目前登入的管理員自身帳號。

## 相關頁面

- [基礎設定](/zh-TW/getting-started/deployment/configuration) —— 磁碟路徑、環境變數、啟動參數與完整 `config.yaml` 參考
- [驗證與安全](/zh-TW/getting-started/deployment/authentication) —— Basic Auth、多使用者帳號、密碼重設與 SSO
- [驗證與配額](/zh-TW/getting-started/deployment/auth-and-quota) —— 自助註冊、GitHub / Discord OAuth 與儲存配額
- [公告](/zh-TW/getting-started/deployment/announcements) —— 向多使用者帳號廣播通知
- [伺服端外掛](/zh-TW/getting-started/deployment/server-plugins) —— 安裝與維護後端外掛
- [儲存審查](/zh-TW/operations/sync/storage-inspector) —— 審查伺服端與瀏覽器儲存佔用

:::
