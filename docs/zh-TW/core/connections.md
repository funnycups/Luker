# API 連線

::: tip API 連線的作用
設定外部或本機大型語言模型服務以驅動對話生成，並將連線參數儲存為具名的**連線設定檔**，供主聊天與各背景外掛統一選用。
:::

::: quick

## 第一步：取得 API 金鑰或準備本機服務位址 {#quick-prerequisites}

在開啟 Luker 設定面板前，先從任意模型供應商取得 API 金鑰：

- **OpenAI**：前往 [platform.openai.com/api-keys](https://platform.openai.com/api-keys) 建立金鑰
- **Anthropic Claude**：前往 [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) 建立金鑰
- **Google Gemini**：前往 [aistudio.google.com/apikey](https://aistudio.google.com/apikey) 建立金鑰
- **OpenRouter 多模型聚合**：前往 [openrouter.ai/keys](https://openrouter.ai/keys) 建立金鑰
- **自訂介面或本機推理服務**：準備好相容介面的 Base URL 如 `http://127.0.0.1:11434/v1` 及對應金鑰

## 第二步：連線主聊天模型 {#quick-connect}

1. 點擊頂部導覽列的**API 連線**圖示開啟連線面板。
2. 將 **API** 類型設為**聊天補全**。
3. 在**聊天補全來源**中選擇對應供應商；連線通用 OpenAI 格式的自訂介面或本機服務時選擇<strong>自定義（相容 OpenAI）</strong>。
4. 貼上 API 金鑰。Luker 中包含 OpenAI、Claude、Google AI Studio、OpenRouter 在內的主流官方聊天補全來源皆原生支援展開**API 接入點**填寫自訂 **Base URL**；直連官方位址時保持留空即可。
5. 點擊**連線**，等待狀態變為已連線，再從模型下拉清單中選擇目標模型。

## 第三步：儲存為具名連線設定檔 {#quick-save-profile}

1. 在**API 連線**面板下方找到**連線設定檔 → 對話**區域，點擊**建立新的連線設定檔**。

![在 API 連線面板中建立新的連線設定檔](/images/connections/01-save-profile.png)

2. 在彈窗中輸入易區分的名稱如 `Claude-主力` 或 `OpenRouter-輕量`，點擊確認儲存。

![輸入名稱並儲存新的連線設定檔](/images/connections/01b-create-profile-dialog.png)

3. 確認下拉選單目前已選取剛儲存的設定檔名稱。

## 第四步：為背景外掛設定全域預設連線 {#quick-plugin-linkage}

**記憶圖**、**多 Agent 編排**、**圖像生成與 AI 插圖**、**TTS NPC 對白歸屬**、**聯網搜尋**與**工作台**的模型下拉選單僅列出已儲存的**連線設定檔**：

![外掛連線下拉選單中選擇已儲存的連線設定檔](/images/connections/02-plugin-select-profile.png)

如需讓各背景外掛自動共用一套預設輕量模型：
1. 在**API 連線**面板中切換至**連線設定檔 → 背景輔助**。
2. 將**全域背景輔助模型**設為已儲存的輕量設定檔，將**全域背景功能預設**設為內建 `plugin-only` 預設。

![全域背景輔助模型與功能預設設定](/images/connections/03-background-auxiliary.png)

## 第五步：依需開啟斷句續寫與失敗重試 {#quick-reliability}

遇到模型輸出半途中斷或介面頻繁報錯時，在**連線設定檔 → 對話**下方展開**進階**，設定對應選項後點擊**將目前設定儲存至此設定檔**：

- **回覆因審查或長度上限被截斷**：勾選**回覆被截斷時自動繼續**，並將**最大自動繼續次數**設為 `3`。
- **介面不穩定或頻繁回傳 `429` 限流與 `5xx` 錯誤**：將**請求重試次數上限**設為 `3`，在**重試狀態碼白名單**中填入 `429, 500-599`；依需補充<strong>每分鐘請求數（0 = 不限制）</strong>與<strong>請求超時（秒，0 = 禁用）</strong>。

## 第六步：驗證效果 {#quick-verify}

1. 確認**API 連線**頂部狀態顯示已連線及目前模型名稱。
2. 確認已儲存的設定檔名稱同時出現在**連線設定檔**下拉選單及任意外掛的連線下拉選單中。
3. 開啟任意角色聊天並傳送一則測試訊息，確認模型正常回傳回覆。

:::

::: full

## 支援的 API 類型

### 聊天補全

| 供應商 | 適用模型 |
|---|---|
| **OpenAI / OpenAI Responses** | GPT 系列模型 |
| **Claude** | Anthropic Claude 系列模型 |
| **Google AI Studio / Google Vertex AI** | Gemini 系列模型 |
| **OpenRouter** | 多供應商聚合路由服務 |
| **自定義（相容 OpenAI）** | 相容 OpenAI 聊天補全協定的第三方或自建服務 |

### 文字補全

| 供應商 | 用途 |
|---|---|
| **KoboldAI / KoboldCpp** | 本機開源模型推理 |
| **Ollama** | 本機模型管理與推理 |
| **llama.cpp / TabbyAPI** | 本機推理後端 |
| **Text Generation WebUI** | 本機 Web 推理服務 |

商業雲端服務使用**聊天補全**模式，本機推理後端通常同時支援兩種模式。

## 儲存連線設定 {#儲存連線設定}

**API 連線**面板底部的**連線設定檔**用於儲存 API 來源、接入點位址、金鑰參照、模型與可靠性參數，供主聊天與外掛複用。

::: warning 外掛僅支援選用已儲存的連線設定檔
**記憶圖**、**多 Agent 編排**、**圖像生成與 AI 插圖**、**TTS NPC 對白歸屬**、**聯網搜尋**與**工作台**的模型下拉選單僅讀取已儲存的**連線設定檔**。僅在面板中暫時填寫但未儲存的連線設定，無法在外掛下拉選單中選取。
:::

```d2
direction: right

PROFILES: "已儲存連線設定檔" {
  CHAT: "對話設定檔" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  AUX: "背景輔助設定檔" {
    style.fill: "#e0f2f1"
    style.stroke: "#00695c"
    style.bold: true
    style.font-size: 18
  }
  VEC: "嵌入 / 重排序" {
    style.fill: "#fff8e1"
    style.stroke: "#f57f17"
    style.bold: true
    style.font-size: 18
  }
}

MAIN: "主聊天生成" {
  style.bold: true
  style.font-size: 18
}

PLUGINS: "外掛連線下拉選單" {
  grid-columns: 2
  MG: "記憶圖" { style.font-size: 16 }
  ORCH: "多 Agent 編排" { style.font-size: 16 }
  IMG: "AI 插圖" { style.font-size: 16 }
  TTS: "TTS 歸屬" { style.font-size: 16 }
  SEARCH: "聯網搜尋" { style.font-size: 16 }
  WB: "工作台" { style.font-size: 16 }
}

PROFILES.CHAT -> MAIN
PROFILES.CHAT -> PLUGINS
PROFILES.AUX -> PLUGINS
PROFILES.VEC -> PLUGINS
```

### 建立與管理對話設定檔

開啟**API 連線 → 連線設定檔 → 對話**：

1. 在上方設定好 API 類型、來源、金鑰、接入點位址與模型。
2. 點擊**建立新的連線設定檔**，輸入便於辨識的名稱並儲存。
3. 使用設定檔下拉選單旁的工具列按鈕維護設定檔：
   - **檢視連線設定檔詳細資訊** —— 檢視目前設定檔儲存的完整參數。
   - **將目前設定儲存至此設定檔** —— 用目前面板參數覆蓋所選設定檔。
   - **重新命名連線設定檔** —— 修改設定檔顯示名稱。
   - **還原此設定檔已儲存的設定** —— 放棄未儲存修改，重新載入該設定檔。
   - **刪除連線設定檔** —— 刪除所選設定檔。

![在 API 連線面板中儲存連線設定檔](/images/connections/01-save-profile.png)

![建立連線設定檔彈窗，顯示介面、模型、金鑰摘要與設定檔名稱](/images/connections/01b-create-profile-dialog.png)

儲存完成後，該設定檔即出現在各外掛的連線下拉選單中：

![在外掛下拉選單中選用已儲存的連線設定檔](/images/connections/02-plugin-select-profile.png)

### 連線設定檔分類分頁

**連線設定檔**依用途劃分分頁：

- **對話** —— 儲存用於主聊天與外掛 LLM 請求的聊天補全與文字補全連線設定檔。
- **嵌入** —— 儲存用於向量儲存與記憶圖 RAG 召回的向量嵌入模型設定檔。
- **重排序** —— 儲存用於向量檢索後對候選結果重新評分的重排模型設定檔。
- **背景輔助** —— 設定**全域背景輔助模型**與**全域背景功能預設**；當記憶圖、多 Agent 編排、聯網搜尋、TTS 歸屬、圖像生成或工作台留空自身設定槽位時，自動繼承此處的模型與預設。

![背景輔助分頁，設定全域背景輔助模型與全域背景功能預設](/images/connections/03-background-auxiliary.png)

## API 金鑰與接入點設定

### 取得 API 金鑰

- **OpenAI**：前往 [platform.openai.com](https://platform.openai.com) 建立金鑰
- **Anthropic**：前往 [console.anthropic.com](https://console.anthropic.com) 建立金鑰
- **Google AI Studio**：前往 [aistudio.google.com](https://aistudio.google.com) 取得金鑰
- **OpenRouter**：前往 [openrouter.ai](https://openrouter.ai) 取得金鑰

API 金鑰儲存在 Luker 伺服端，可透過**管理 API 金鑰**進行管理。

### 接入點與網路代理

- **API 接入點 → Base URL** —— OpenAI、Claude、Google AI Studio、OpenRouter 等多數官方聊天補全來源以及<strong>自定義（相容 OpenAI）</strong>均原生提供該欄位。留空時請求官方預設位址；填入自訂相容介面位址後，使用上方金鑰向該位址發起請求。
- **連線設定檔 → 進階 → 網路代理** —— 填入代理 URL 後，該設定檔的聊天補全請求與模型清單拉取均透過此代理傳送；留空則使用全域代理。

### 設定檔進階選項

在**連線設定檔 → 對話 → 進階**中，可為單一設定檔獨立設定容錯與執行策略，修改後點擊**將目前設定儲存至此設定檔**：

- **輸出因審查或長度上限被截斷** —— 勾選**回覆被截斷時自動繼續**並設定**最大自動繼續次數**如 `3`，在模型中途截斷時自動銜接續寫。
- **介面不穩定、頻繁觸發 `429` 限流或 `5xx` 報錯** —— 設定**請求重試次數上限**如 `3` 與**重試狀態碼白名單**如 `429, 500-599`；留空時預設重試 `429` 與全部 `5xx`。可搭配<strong>每分鐘請求數（0 = 不限制）</strong>控制速率上限，並設定<strong>請求超時（秒，0 = 禁用）</strong>避免長時卡住。
- **純文字函式呼叫**、重試格式錯誤的純文字工具呼叫與重試次數 —— 為缺少原生工具呼叫能力的模型啟用文字協定工具呼叫，詳見[函式呼叫執行環境](/zh-TW/operations/architecture/function-call-runtime)。

## 動態模型清單與自訂模型

Luker 支援從 OpenAI、Claude、Vertex AI 以及各類 OpenAI 相容服務即時取得最新可用模型清單，取代靜態寫死清單。

若某供應商回傳的清單中缺少目標模型，可在聊天補全區域展開**自訂模型**，依每行一個模型 ID 填入並點擊**套用自訂模型**。自訂模型清單隨目前連線設定檔一併儲存。

## 提示詞快取

### Claude 提示詞快取

在 Claude、OpenRouter、Electron Hub 與 NanoGPT 設定檔下，展開**連線設定檔 → 進階 → Claude 提示詞快取**：

- **快取 system prompt** —— 為系統提示詞加上快取標記。
- **使用 1 小時 TTL（代替 5 分鐘）** —— 在支援的供應商上申請延長快取存活時間。
- **在對話歷史指定深度快取（-1 表示停用）** —— 在指定訊息深度放置歷史快取斷點。

### OpenRouter Gemini 提示詞快取

在**連線設定檔 → 進階 → OpenRouter Gemini 提示詞快取**中啟用**快取穩定的聊天歷史**，可為宣告支援顯式快取的 OpenRouter Gemini 模型快取包含系統提示、摘要與較早歷史對話的前綴。

**不快取最近幾輪**預設為 `2` 個完整回合，目前使用者輸入始終排除在快取前綴外。當正則或擴充功能依深度改寫較早訊息時，應調大該值。連續的使用者訊息合併計為一個回合，工具回傳結果歸入目前回合。

Luker 將單一快取斷點固定在穩定的歷史邊界並在重用前校驗前綴；超過五分鐘，或發生訊息編輯、切換回覆、摘要替換、上下文裁剪、系統提示變動或工具變更時，重新選取新邊界。短對話可使用**快取 system prompt**；啟用歷史快取時僅發出歷史斷點，並優先保留擴充功能提供的顯式標記。

上述設定隨連線設定檔儲存，也可透過 `/gemini-enable-history-cache` 與 `/gemini-cache-keep-recent-turns` 讀寫，或在**管理面板 → 後端 → 設定 → AI 提供商 → Gemini**中調整伺服端預設值，詳見[管理面板](/zh-TW/getting-started/deployment/admin-panel#visual-config-center)，亦可在 `config.yaml` 中設定 `gemini.enableHistoryCache` 與 `gemini.cacheKeepRecentTurns`。

在[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)中檢查發出請求，確認選中歷史訊息的最後一個文字區塊包含 `cache_control: { "type": "ephemeral" }`，並跨回合核對 OpenRouter 回傳的 `usage.prompt_tokens_details.cached_tokens`。顯式快取的寫入與儲存依供應商規則計費，詳見 [OpenRouter Gemini 快取文件](https://openrouter.ai/docs/guides/best-practices/prompt-caching#google-gemini)。

## 與預設解耦的關係

Luker 將連線參數與生成參數分離管理：

- **連線設定檔**負責 API 類型、位址、金鑰、模型、代理與快取設定。
- **聊天補全預設**負責提示詞結構與取樣參數。

切換連線設定檔時提示詞預設保持原樣，切換預設時目前 API 連線保持原樣。詳見[預設基礎](/zh-TW/core/presets/)與[預設解耦](/zh-TW/operations/architecture/preset-decoupling)。

## 斜線命令

| 命令 | 說明 |
|---|---|
| `/profile [名稱]` | 切換至指定連線設定檔，或檢視目前設定檔名稱 |
| `/profile-list` | 列出全部已儲存的對話連線設定檔 |
| `/profile-create <名稱>` | 將目前連線參數儲存為新設定檔 |
| `/profile-update` | 用目前連線參數更新已選取的設定檔 |

## 相關頁面

- [預設基礎](/zh-TW/core/presets/)
- [預設解耦](/zh-TW/operations/architecture/preset-decoupling)
- [請求檢查器](/zh-TW/operations/diagnostics/request-inspector)
- [函式呼叫執行環境](/zh-TW/operations/architecture/function-call-runtime)

:::
