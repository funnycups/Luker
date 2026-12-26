# 改進總覽

::: tip Luker 核心架構解決的問題
Luker 對 SillyTavern 的資料儲存、增量同步、預設解耦、函式呼叫、網路傳輸與生成管線進行了系統重構，降低資料遺失風險、消除設定耦合，並提升長對話與弱網環境下的執行穩定性。
:::

Luker 改造了資料儲存方式、預設與連線的職責邊界、生成請求處理流程以及擴充工具能力。具體操作與設定步驟見對應功能頁面。

## 改進一覽

| 分類 | 改進 | 解決的問題 |
| --- | --- | --- |
| 架構 | [預設解耦](/zh-TW/operations/architecture/preset-decoupling) | 切換預設時保持目前 API 連線不變 |
| 架構 | [增量同步](/zh-TW/operations/architecture/incremental-sync) | 儲存時僅傳輸變更欄位，降低頻寬消耗與並行衝突 |
| 架構 | [後端即時儲存](/zh-TW/operations/architecture/backend-storage) | 變更到達伺服端即寫入磁碟，避免瀏覽器當機遺失資料 |
| 功能 | [函式呼叫執行環境](/zh-TW/operations/architecture/function-call-runtime) | 原生與純文字模型共用統一工具呼叫執行環境 |
| 功能 | [角色卡綁定預設與人設](/zh-TW/core/presets/card-bound) | 角色卡攜帶作者推薦的生成預設與專屬人設 |
| 功能 | [請求檢查器](/zh-TW/operations/diagnostics/request-inspector) | 檢視每次請求的輸入、輸出、報錯與 Token 用量 |
| 功能 | [預設關聯世界書](/zh-TW/core/presets/world-info) | 切換預設時自動啟用對應世界書 |
| 功能 | [AI 幫答](/zh-TW/core/chat/impersonate) | 獨立預設與工具呼叫起草回覆，支援多候選草稿選擇 |
| 功能 | [技能](/zh-TW/advanced/skills/) | 將長提示詞拆分為依需讀取的可重用知識包 |
| 基礎設施 | [統一生成層](/zh-TW/operations/architecture/generation-layer) | 多家後端共享同一套串流解析、計量與確認管線 |
| 基礎設施 | [效能最佳化](/zh-TW/operations/architecture/performance) | 並行載入資源、懶載入索引以加快啟動與日常操作 |
| 基礎設施 | [WebSocket 代理](/zh-TW/operations/architecture/ws-proxy) | 持久通道與斷點續傳維持弱網下的生成穩定 |
| 基礎設施 | [認證與配額](/zh-TW/getting-started/deployment/auth-and-quota) | 面向多人共享執行個體的 OAuth 登入與儲存容量管理 |

進階創作與自動化能力參閱[工作台](/zh-TW/advanced/workbench/)、[記憶圖](/zh-TW/advanced/memory-graph)、[多 Agent 編排](/zh-TW/advanced/orchestrator/)、[聯網搜尋](/zh-TW/extensions/search-tools)與 [CardApp](/zh-TW/advanced/cardapp/)。

## 架構改進

### 預設解耦

SillyTavern 將 API 連線參數與生成預設打包在同一設定物件中，切換模型或預設時容易相互覆蓋。

Luker 將兩者分離：**連線設定檔**負責接入點、金鑰與模型，**聊天補全預設**負責提示詞結構與取樣參數。任意預設均可搭配任意連線，並支撐角色卡綁定預設與外掛連線複用。

詳見[預設解耦](/zh-TW/operations/architecture/preset-decoupling)與[API 連線](/zh-TW/core/connections)。

### 增量同步

全量儲存每次編輯均序列化並上傳整個聊天檔案，對話變長後頻寬開銷與並行覆蓋風險隨之放大。

Luker 僅傳輸變更內容：附加新訊息、依行修補訊息以及深度合併中繼資料。伺服端在每次寫入後校驗 integrity UUID，並行衝突時回傳 `409 Conflict`。設定儲存沿用相同增量機制。

詳見[增量同步](/zh-TW/operations/architecture/incremental-sync)。

### 後端即時儲存

由前端擇機觸發儲存存在未寫入磁碟的窗口，瀏覽器當機或頁面意外關閉會導致近期修改與回覆遺失。

Luker 將持久化職責移至伺服端：變更與生成結果到達即寫入磁碟，前端串行傳送聊天寫入請求，後端透過 Generation Acknowledge 確認落盤後再回傳回應，並支援自動聊天備份。

詳見[後端即時儲存](/zh-TW/operations/architecture/backend-storage)。

## 功能增強

### 函式呼叫執行環境

不同模型對工具呼叫的支援各異，部分模型原生輸出結構化呼叫，其餘僅輸出純文字。

Luker 提供統一函式呼叫執行環境，兼顧原生工具協定與純文字提示解析，對上層擴充暴露一致的工具介面，並在連線設定檔中提供獨立的開關與重試選項。

詳見[函式呼叫執行環境](/zh-TW/operations/architecture/function-call-runtime)。

### 角色卡綁定預設與人設

角色卡可內嵌推薦預設與角色專屬人設，開啟角色時自動套用，切離角色時恢復先前設定；綁定項目在選擇器中帶有標記並隨角色卡匯入匯出。

詳見[角色卡綁定預設與人設](/zh-TW/core/presets/card-bound)。

### 請求檢查器

請求檢查器即時記錄串流文字、圖像生成、向量嵌入與重排請求的傳送載荷、回傳結果、時長、協定報錯與 Token 用量，與檔案儲存配額彼此獨立。

詳見[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)。

### AI 幫答

AI 幫答使用獨立的聊天補全連線設定檔與內建 `plugin-only` 預設，透過工具呼叫提交起草內容，回傳多則候選時彈出草稿選擇視窗。

詳見[AI 幫答](/zh-TW/core/chat/impersonate)。

### 技能

技能將可重用的寫作規則、審查清單與工作流從臃腫的系統提示詞中拆出，供 agent 依名稱依需讀取，並可隨角色卡或預設分發。

詳見[技能概覽](/zh-TW/advanced/skills/)與[創作技能](/zh-TW/advanced/skills/authoring)。

## 基礎設施

### 統一生成層

統一生成層將多後端請求轉發、SSE 串流解析、錯誤規範化、Token 計量與生成確認收斂為統一後端管線，使各供應商行為保持一致。

詳見[統一生成層](/zh-TW/operations/architecture/generation-layer)。

### 認證與配額

多人共享執行個體支援在管理面板設定 GitHub 與 Discord OAuth 登入、依使用者分配儲存配額，並在日誌中審查服務活動。

詳見[認證與配額](/zh-TW/getting-started/deployment/auth-and-quota)。

### 其他執行改進

- [API 連線](/zh-TW/core/connections) —— 可重用連線設定檔、獨立網路代理、動態模型清單與提示詞快取
- [預設分組](/zh-TW/core/presets/preset-groups)與[提示詞分組](/zh-TW/core/presets/prompt-groups) —— 摺疊組織大規模預設與提示詞條目
- [鉤子執行排序](/zh-TW/operations/diagnostics/hook-order) —— 依事件獨立指定內建與第三方擴充功能執行順序
- [同步總覽](/zh-TW/operations/sync/) —— 跨裝置區域網路直連配對與加密 S3 同步
