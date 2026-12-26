# 後端即時儲存

::: tip 伺服端優先寫入磁碟以防意外遺失
Luker 將資料變更與 AI 生成結果的落盤時機前移至伺服端回應之前，消除瀏覽器當機、分頁意外關閉或網路中斷造成的未儲存窗口。
:::

## 問題背景

由前端觸發整檔案上傳儲存的模式存在以下風險：

- **瀏覽器當機** —— 儲存請求發出前的未儲存修改全部遺失。
- **網路中斷** —— 儲存請求因斷網失敗導致變更未寫入磁碟。
- **生成中斷** —— 回覆傳輸途中斷開導致已生成文字遺失。
- **競態覆蓋** —— 並行全量儲存互相覆蓋較早寫入。

## 資料變更即時持久化

經由[增量同步](/zh-TW/operations/architecture/incremental-sync)端點到達伺服端的全部變更均直接寫入磁碟，不經延遲回寫快取。每次追加、修補或中繼資料合併完成後，後端同步更新聊天狀態檔案中的 integrity UUID 與時間戳。

## 聊天狀態檔案 {#chat-state-file}

每個聊天在同目錄下配對儲存狀態檔案，記錄：

- **integrity** —— 目前檔案的 integrity UUID，用於[並行衝突偵測](/zh-TW/operations/architecture/incremental-sync#integrity-hash-並行衝突偵測)。
- **updated_at** —— 最近一次寫入時間戳。

將同步中繼資料與聊天主檔案分離，避免僅為更新 integrity 而重寫整個聊天檔案。訊息記錄、同步狀態與各外掛命名空間狀態同屬該聊天，並隨聊天一起移動、備份與還原。舊版本遷移的聊天若缺少狀態檔案，首次寫入時自動建立。

## Generation Acknowledge

統一生成層在伺服端完成生成結果持久化後再向前端回傳確認回應：

```d2
shape: sequence_diagram

FE: "前端"
BE: "後端（統一生成層）"
LLM: "上游 LLM"
Disk: "磁碟"

FE -> BE: "發起 AI 生成請求"
BE -> LLM: "轉發請求"
LLM -> BE: "串流回應"
BE -> Disk: "即時持久化生成結果"
Disk -> BE: "寫入完成"
BE -> FE: "回傳回應 + acknowledge"
FE -> FE: "更新本地 integrity 狀態"

BE."即使前端在收到 ack 後當機,資料已落盤"
```

持久化在回傳回應前完成，前端收到確認後更新本機 integrity 狀態。

::: tip 與前端擇機儲存的對比
將寫入磁碟的時機前移至後端回應之前，消除回覆到達瀏覽器與整檔案回傳之間的遺失窗口。
:::

## 序列化聊天寫入 {#序列化聊天寫入}

前端依序串行化聊天寫入任務，同時後端對每次寫入執行 integrity 校驗：

1. 前端將寫入任務依到達順序排隊。
2. 逐一向增量端點提交寫入請求。
3. 每次寫入成功後，後端更新聊天狀態檔案中的 integrity UUID。
4. 攜帶過期 integrity 的請求收到 `409 Conflict`。

## 與增量同步的協作

後端即時儲存與[增量同步](/zh-TW/operations/architecture/incremental-sync)分工協作：

- **增量同步**負責僅傳輸變更行與變更欄位。
- **後端即時儲存**負責變更到達伺服端後立即寫入磁碟。
- **聊天狀態檔案**透過 integrity UUID 對齊前後端寫入基線。

## 相關頁面

- [增量同步](/zh-TW/operations/architecture/incremental-sync)
- [改進總覽](/zh-TW/operations/architecture/overview)
