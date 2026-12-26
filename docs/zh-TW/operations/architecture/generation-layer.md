# 統一生成層

::: tip 多模型後端共享同一條生成管線
統一生成層將原本分散在各 API 端點中的請求轉發、SSE 串流解析、Token 計量、錯誤規範化與持久化確認收斂至單一後端模組，使所有供應商保持一致行為。
:::

## 問題背景

為 OpenAI、Anthropic、Google、Kobold 等不同後端分別維護獨立請求程式碼會導致串流解析重複、錯誤格式與 Token 統計不一致，並提高新增後端的接入成本。

## 解決方案

Luker 透過 `/api/backends/luker-generation` 統一接收前端生成請求，依據目前聊天補全來源轉發至對應上游服務，並在同一管線中完成串流回應解析、Token 計量、生成確認與持久化。

### 多後端統一封裝

統一生成層涵蓋以下後端：

- **OpenAI** 及其相容 API
- **Anthropic** Claude
- **Google** Gemini 與 Vertex AI
- **Kobold** 與 **TabbyAPI**
- 其他相容聊天補全協定的後端

各後端獨立路由保留並接入請求檢查器，統一生成層提供完整的串流處理與持久化確認管線。

### 共享 Token 計量

統一生成層在請求關鍵節點呼叫[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)：

1. 串流傳輸完成後呼叫 `completeInspectionFromStream` 記錄串流事件中的 Token 用量。
2. 請求失敗時呼叫 `failInspection` 記錄錯誤資訊。
3. 生成中止時呼叫 `abortInspection` 記錄中斷狀態。

後端端點在接收請求時呼叫 `startInspection`，保證各供應商均產出一致的用量記錄。

### 統一串流處理

共享的 SSE 串流處理涵蓋：

- 解析不同後端的 SSE 事件格式。
- 從串流事件中擷取 Token 用量。
- 統一處理串流中斷與恢復。
- 配合 [WebSocket 代理](/zh-TW/operations/architecture/ws-proxy) 實現串流偏移斷點續傳。

### 統一錯誤處理

各上游後端的異構報錯在統一生成層規範化為一致的錯誤回應結構。

## 架構關係

```d2
direction: down

FE: "前端發起 AI 生成請求"
EP: "各後端端點檔案\nchat-completions.js / kobold.js / ..." {
  shape: diamond
}
UL: "統一生成層\n/api/backends/luker-generation" {
  style.fill: "#e1f5ff"
}
INSP: "請求檢查器\nToken 計量" {
  style.fill: "#fff3e0"
}
SSE: "SSE 串流解析\n統一串流處理"
ERR: "錯誤規範化"
UPSTREAM: "上游 AI 服務\nOpenAI / Anthropic / Google / Kobold ..."

FE -> EP
EP -> INSP: "startInspection"
EP -> UL
UL -> SSE
UL -> INSP
UL -> ERR
UL -> UPSTREAM
UPSTREAM -> SSE: "串流回應" {style.stroke-dash: 3}
SSE -> INSP: "completeInspectionFromStream"
ERR -> INSP: "failInspection"
```

::: info 伺服端自動生效
統一生成層作為後端內部模組自動執行，無需手動設定。
:::

## 與其他模組的關係

- **[請求檢查器](/zh-TW/operations/diagnostics/request-inspector)** —— 接收統一生成層上報的生命週期狀態與 Token 用量。
- **[認證與配額](/zh-TW/getting-started/deployment/auth-and-quota)** —— 儲存配額中介軟體在生成層之前執行，攔截超額請求。
- **聊天持久化** —— 生成完成後觸發 `acknowledge-generation`，將已落盤的回覆與聊天記錄關聯。
