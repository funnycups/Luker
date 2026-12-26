# 函式呼叫執行環境

::: tip 相容原生與純文字模型的統一工具呼叫
Luker 內建統一函式呼叫執行環境，原生支援工具呼叫的模型走標準結構化協定，缺少原生能力的模型自動切換至提示詞引導的純文字解析協定，使所有擴充工具以一致方式運作。
:::

## 統一的函式呼叫框架

函式呼叫執行環境統一管理工具註冊、呼叫、串流重組與結果注入：

- **模型無關** —— 同一套工具定義跨不同 LLM 供應商直接複用。
- **協定透明** —— 上層擴充註冊一次工具即可同時相容原生模式與純文字模式。
- **串流相容** —— 串流回應中分散的工具呼叫片段在執行前自動重組為完整結構。

```d2
direction: down

REG: "註冊工具 · 統一 schema 格式"
DECIDE: "模型原生支援 tool call?" {
  shape: diamond
}

NATIVE: "原生模式" {
  style.fill: "#e8f5e9"
  N_SCHEMA: "轉換為模型要求的 schema"
  N_REQ: "請求中附加 tools 欄位"
  N_RESP: "模型回傳結構化 tool_calls"
  N_PARSE: "解析並執行工具"
  N_SCHEMA -> N_REQ -> N_RESP -> N_PARSE
}

TEXT: "純文字模式" {
  style.fill: "#fff3e0"
  T_PROTO: "向 System Prompt 注入工具協議描述"
  T_RESP: "模型回傳普通文字"
  T_EXTRACT: "正則擷取工具呼叫標記"
  T_EXEC: "解析並執行工具"
  T_PROTO -> T_RESP -> T_EXTRACT -> T_EXEC
}

INJECT: "結果注入上下文 · 繼續生成"

REG -> DECIDE
DECIDE -> NATIVE.N_SCHEMA: "是"
DECIDE -> TEXT.T_PROTO: "否"
NATIVE.N_PARSE -> INJECT
TEXT.T_EXEC -> INJECT
```

## 原生模式

當所連 OpenAI、Claude、Gemini 等模型支援原生 Function Calling 時，執行環境依以下流程運作：

1. 將已註冊工具轉換為目標模型的原生 schema 格式。
2. 在發出的請求中附帶工具定義。
3. 解析模型回傳的結構化工具呼叫。
4. 執行對應工具函式。
5. 將結果注入上下文並繼續生成。

## 純文字模式

對於不支援原生工具呼叫的模型，執行環境在系統提示詞中注入工具協定並從文字回覆中解析呼叫標記：

1. 在系統提示詞中描述可用工具與參數格式。
2. 接收模型依約定文字標記輸出的工具呼叫。
3. 從文字回應中擷取並解析工具呼叫區塊。
4. 執行工具並將結果注入上下文。
5. 基於工具結果繼續生成後續回覆。

::: tip 純文字模式適用情境
純文字模式適用於本機部署的開源模型及未透傳原生工具呼叫欄位的自訂介面，可在**API 連線 → 連線設定檔 → 對話 → 進階**中單獨設定開關與格式重試次數。
:::

## 多工具呼叫支援

當模型在單次回應中請求多個工具時，執行環境執行全部呼叫、彙總回傳結果並批次注入上下文以觸發後續生成。

## 串流工具呼叫規範化

串流回應中的工具呼叫參數常分散在多個資料區塊內。執行環境自動緩衝並重組分散片段，使上層邏輯在串流與非串流情境下收到一致的呼叫結構。

## 可設定的錯誤處理

工具執行失敗時，執行環境將包含工具名稱與失敗原因的結構化錯誤注入上下文，由模型決定修正參數重試、換用其他工具或直接基於現有資訊回覆。

## 連線設定檔中的獨立開關

函式呼叫開關與純文字協定參數儲存在各**連線設定檔**中，與聊天補全預設分離：

- 主力連線啟用完整函式呼叫。
- 備用或輕量連線關閉函式呼叫以節省 token。
- 依設定檔單獨調整純文字重試策略，並配合[預設解耦](/zh-TW/operations/architecture/preset-decoupling)獨立切換預設。

## 內建與擴充工具

聯網搜尋外掛註冊全域網頁搜尋與網頁讀取工具，搜尋引擎支援 DuckDuckGo、SearXNG、Brave Search、Tavily、Exa、Serper、SerpApi、Z.AI 與 DeepSeek；工作台 AI 問問、多 Agent 編排與 CardApp Studio 各自使用獨立隔離的工具集合。

::: info 擴充註冊工具
第三方擴充透過 `context.registerFunctionTool()` 註冊自訂工具，自動適配原生模式與純文字模式，詳見[擴充 API —— 工具註冊](/zh-TW/development/extension-api/generation#工具註冊)。
:::

## 底層實作

函式呼叫系統由以下核心模組協作構成：

| 模組 | 檔案 | 職責 |
| --- | --- | --- |
| **ToolManager** | `tool-calling.js` | 全域工具註冊表、schema 轉換、串流工具呼叫片段重組、工具執行編排與結果注入 |
| **函式呼叫執行環境** | `function-call-runtime.js` | 純文字協定注入（`buildPlainTextToolProtocolMessage`）、文字回應呼叫擷取（`extractAllFunctionCallsFromText` / `extractToolCallsFromTextResponse`）與提示詞附加文字合併（`mergeUserAddendumIntoPromptMessages` / `mergeSystemAddendumIntoPromptMessages`） |
| **請求引擎** | `openai.js`（`sendOpenAIRequest`） | 預設解析、連線覆寫與上游 API 請求分發 |

在**原生模式**下，`ToolManager` 轉換工具 schema，`sendOpenAIRequest` 附帶至請求，隨後由 `ToolManager` 解析、執行並注入結果；在**純文字模式**下，由 `function-call-runtime.js` 完成協定注入與文字解析後再交由 `ToolManager` 執行。

擴充如需在獨立上下文中發起帶工具呼叫的 LLM 請求，可直接呼叫 `sendOpenAIRequest` 並傳入 `tools` 與 `toolChoice`，詳見[擴充 API —— 發送 LLM 請求](/zh-TW/development/extension-api/generation#發送-llm-請求)。

## 相關頁面

- [改進總覽](/zh-TW/operations/architecture/overview)
- [預設解耦](/zh-TW/operations/architecture/preset-decoupling)
- [擴充 API](/zh-TW/development/extension-api/)
