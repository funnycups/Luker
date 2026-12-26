# Luker 是什麼

::: tip Luker 簡介
Luker 是基於 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 深度重構的角色扮演聊天平台，完整相容 SillyTavern 的角色卡、世界書、聊天記錄、預設與擴充功能，並內建記憶圖、多 Agent 編排、CardApp 與後端即時架構。
:::

## 核心特性概覽

### 工作台

透過快速鍵 `Alt+W`、魔杖選單 → **工作台**或介面入口開啟統一工作區，整合快速設定、提示詞 token 分解、本機排查建議、記憶圖、編排與圖像生成檢視，以及統一的 **AI 問問**。可在同一介面完成排障、即時頁面操作，以及角色卡、世界書、預設、記憶結構、編排設定與生圖設定的差異預覽編輯和復原。

→ [工作台](/zh-TW/advanced/workbench/)

### 記憶圖

基於知識圖譜的角色記憶系統，在回覆後將對話中的事件、人物、地點與主線提取為帶類型的關聯節點。生成回覆前透過 **LLM 召回**或 **RAG 召回**檢索與目前場景最相關的節點並注入上下文，提取過程支援內建流程與編排器子 agent。

→ [記憶圖](/zh-TW/advanced/memory-graph)

### 多 Agent 編排

在創作模型生成正文前調度 agent 團隊探索上下文並完成場景規劃，支援 **Spec**、**單 Agent**、**Agenda**、**Loop** 與 **Director** 執行模式。執行過程即時串流展示在**執行面板**懸浮窗中，並記錄在**工作台 → 編排**中，編排設定支援綁定角色卡並隨卡匯入匯出。

→ [多 Agent 編排](/zh-TW/advanced/orchestrator/)

### 技能

遵循 Anthropic Claude Skills 格式的可重用知識包，供 agent 按需讀取。預設 Director 設定附帶內建技能，技能可隨角色卡或預設分發。

→ [技能](/zh-TW/advanced/skills/)

### CardApp 與 CardApp Studio

角色卡內嵌應用執行環境，提供上下文 API 與生命週期管理，配套全螢幕開發環境 **CardApp Studio**，整合語法高亮編輯器、檔案樹、即時聊天預覽、AI 輔助編碼與版本歷史。

→ [CardApp 概覽](/zh-TW/advanced/cardapp/) · [CardApp Studio](/zh-TW/advanced/cardapp/studio) · [工作台 AI 問問](/zh-TW/advanced/workbench/ai-assistant)

### 角色卡綁定預設與人設

角色卡可內嵌專屬聊天補全預設與角色專屬人設。綁定項目僅在目前角色下生效，並隨標準 PNG 與 JSON 角色卡匯出和匯入往返。

→ [角色卡綁定預設與人設](/zh-TW/core/presets/card-bound) · [人設管理](/zh-TW/core/characters/personas)

### 搜尋外掛

使用設定的搜尋服務為對話提供聯網檢索能力，可作為創作模型的工具呼叫，或作為預請求 agent 在生成前自動搜尋並寫入世界書。

→ [聯網搜尋](/zh-TW/extensions/search-tools)

### 語音朗讀與 NPC 對白歸屬

支援本機免費、雲端與自託管語音服務商及角色語音映射。開啟 NPC 對白歸屬後，背景辨識回覆中每句引號台詞的說話人，使不同 NPC 使用各自聲線朗讀。

→ [TTS 基礎設定與語音映射](/zh-TW/extensions/tts/) · [TTS NPC 對白歸屬](/zh-TW/extensions/tts/npc-attribution)

### 正則腳本與作用範圍

透過全域、角色局部、預設內嵌與外掛註冊正則，按需改寫聊天存檔、介面顯示、發往主模型的提示詞、外掛背景請求與外掛回傳正文。

→ [正則基礎教學](/zh-TW/extensions/regex/) · [正則規則作用範圍](/zh-TW/extensions/regex/scope) · [外掛註冊正則](/zh-TW/extensions/regex/provider)

### 聊天合併與拆分

在任意樓層拆分聊天，或將多段聊天合併為一條對話，同時保持分支歷史一致。

→ [聊天合併與拆分](/zh-TW/core/chat/merge-split)

### 同步、備份與遷移

支援透過配對區域網路裝置或加密 S3 儲存同步所選聊天、角色卡、世界書與設定，提供依資料類別的 ZIP 備份還原與一次性區域網路遷移；首次啟動引導支援匯入既有應用設定與擴充功能設定，便於在新裝置上快速還原環境。

→ [同步概覽](/zh-TW/operations/sync/) · [區域網路同步](/zh-TW/operations/sync/lan-sync) · [S3 同步](/zh-TW/operations/sync/s3-sync) · [使用者設定與介面](/zh-TW/core/settings/user-settings#備份、遷移與儲存)

### 獨立用戶端與更新器

提供面向 macOS、Windows、Linux、Android、iOS 與 HarmonyOS 的獨立用戶端，內建完整伺服端與介面；偵測到新版本時透過彈窗更新器引導升級，並辨識 Docker 部署以提供對應更新步驟。

→ [桌面端 App](/zh-TW/getting-started/clients/desktop) · [Android App](/zh-TW/getting-started/clients/android) · [iOS](/zh-TW/getting-started/clients/ios) · [HarmonyOS App](/zh-TW/getting-started/clients/harmonyos)

### 診斷、認證與配額

提供**請求檢查器**追蹤生成、圖像生成、向量嵌入與重排請求，提供前後端**日誌**檢視器與一鍵除錯包匯出，並支援 GitHub 與 Discord OAuth 登入及依使用者分配儲存配額。

→ [請求檢查器](/zh-TW/operations/diagnostics/request-inspector) · [日誌系統](/zh-TW/operations/diagnostics/logging) · [認證與配額](/zh-TW/getting-started/deployment/auth-and-quota)

## 技術架構亮點

Luker 對前後端核心鏈路進行了系統性重構：

- **函式呼叫執行環境** —— 統一工具呼叫執行環境，相容 OpenAI、Claude、Gemini 等原生 tool call 協定，並為缺少原生支援的模型提供純文字函式呼叫模式。→ [函式呼叫執行環境](/zh-TW/operations/architecture/function-call-runtime)
- **WebSocket 代理** —— 在瀏覽器與伺服端之間建立多工即時通道，承載串流推送與背景任務狀態。→ [WebSocket 代理](/zh-TW/operations/architecture/ws-proxy)
- **增量同步** —— 儲存變更時僅傳送差異增量，搭配防抖與衝突偵測降低頻寬消耗。→ [增量同步](/zh-TW/operations/architecture/incremental-sync)
- **後端即時儲存** —— 在伺服端執行生成並即時落盤，關閉分頁或切換網路時伺服端繼續生成並在回到頁面後自動重連。→ [後端即時儲存](/zh-TW/operations/architecture/backend-storage)
- **統一生成層** —— 將主聊天與外掛背景請求匯入統一生成管線，直接複用已儲存的連線設定檔與補全預設。→ [統一生成層](/zh-TW/operations/architecture/generation-layer)
- **預設解耦** —— 將 API 連線欄位與取樣和提示詞參數分離，自由組合不同模型與提示詞預設。→ [預設解耦](/zh-TW/operations/architecture/preset-decoupling)
- **效能最佳化** —— 最佳化冷啟動、長列表繪製、訊息媒體延遲載入與桌面端和行動端互動流暢度。→ [效能最佳化](/zh-TW/operations/architecture/performance)

→ [改進總覽](/zh-TW/operations/architecture/overview)

## 日常體驗增強

- **撤銷 Toast** —— 在刪除聊天、角色卡、預設、世界書條目、提示詞，以及切換提示詞或調整提示管理員順序後彈出撤銷提示，便於誤操作後立即還原。
- **角色卡創作輔助** —— 提供[逐樓層變數](/zh-TW/core/macros/variable-op-log)、[狀態系統](/zh-TW/core/macros/state-system)、[世界書啟用鏈路追蹤](/zh-TW/core/world-info/trace)與[預設關聯世界書](/zh-TW/core/presets/world-info)。
- **介面與日常設定** —— 在[使用者設定與介面](/zh-TW/core/settings/user-settings)中提供全域設定搜尋、當前聊天工具面板、沉浸模式、行動端背景保活與回覆通知，以及動態模型清單、提示詞與預設分組摺疊和[主題系統](/zh-TW/core/settings/themes)。

## SillyTavern 資料相容性

| 資料類型 | 相容性 |
|---|---|
| 角色卡（PNG / JSON） | 雙向匯入匯出 |
| 世界書 / Lorebook | 直接使用 |
| 聊天記錄 | 直接使用 |
| 聊天補全預設 | 直接使用 |
| 第三方擴充 | 相容，支援 isomorphic-git 回退 |
| 使用者設定 | 直接使用 |

Luker 獨有子系統資料儲存在獨立狀態檔案中，支援在 SillyTavern 與 Luker 之間雙向遷移。遷移前建議備份資料目錄。

## 下一步

→ [快速開始](/zh-TW/getting-started/quick-start) · [從 SillyTavern 遷移](/zh-TW/getting-started/migration/from-sillytavern)
