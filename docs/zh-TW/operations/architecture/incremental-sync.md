# 增量同步

::: tip 增量同步如何降低流量與衝突
Luker 僅傳輸附加的訊息、修補的行與變更的中繼資料欄位，並在每次寫入時校驗 integrity UUID，顯著降低長對話儲存開銷並防止多分頁或跨裝置覆蓋寫入。
:::

## 問題背景

SillyTavern 採用全量儲存模式：每次修改均將整個聊天記錄序列化並覆蓋寫入後端，帶來多項瓶頸：

- **頻寬浪費** —— 數百條訊息或包含擴充中繼資料的長對話單次儲存可達數百 MB。
- **寫入衝突** —— 多分頁或多裝置並行編輯時，後寫入內容會直接覆蓋先寫入內容。
- **效能瓶頸** —— 大型對話的序列化與網路傳輸消耗大量用戶端資源。
- **儲存延遲** —— 全量檔案寫入的磁碟 I/O 難以實現即時落盤。

```d2
direction: right

LK: "Luker：增量寫入" {
  style.fill: "#e8f5e9"
  edit: "使用者編輯一字"
  diff: "計算變更欄位"
  patch: "傳送 1-2 KB 改動"
  apply: "按行索引修補"
  edit -> diff -> patch -> apply
}

ST: "SillyTavern：全量覆蓋" {
  style.fill: "#fff3e0"
  edit: "使用者編輯一字"
  full: "序列化完整聊天 數百 MB"
  overwrite: "整檔案覆蓋寫"
  edit -> full -> overwrite
}
```

## 增量端點

Luker 依修改情境拆分聊天寫入端點：

### 追加訊息（`append`）

傳送新訊息或接收新回覆時，僅將新行附加至聊天檔案末尾，時間複雜度為 O(1)，與對話總長度無關。後端同時對末筆記錄執行去重校驗，防止網路重試引發重複寫入。

### 修補訊息（`patch`）

編輯既有訊息、切換回覆或更新訊息中繼資料時，依訊息行索引修補目標行。單次請求支援批次修補，並透過冪等偵測跳過重複提交。

### 更新中繼資料（`patch-metadata`）

修改聊天標題、標籤或聊天設定時採用深度合併，僅更新請求包含的欄位，其餘擴充中繼資料保持原樣。

## Integrity Hash 並行衝突偵測

每次寫入完成後，後端產生新的 UUID 寫入[聊天狀態檔案](/zh-TW/operations/architecture/backend-storage#chat-state-file)並在回應中回傳。前端快取該值並於下次寫入時攜帶：

1. **匹配** —— 執行寫入並回傳新的 integrity UUID。
2. **不匹配** —— 回傳 `409 Conflict`，表示檔案在上次讀取後已被其他來源修改。

```d2
shape: sequence_diagram

FE: "前端"
BE: "後端"
State: "聊天狀態檔"

第一次寫入：integrity 匹配: {
  FE -> BE: "PATCH（攜帶 integrity=A）"
  BE -> State: "讀取當前 integrity=A"
  BE -> BE: "校驗匹配 → 套用 patch"
  BE -> State: "寫入新 integrity=B"
  BE -> FE: "200 OK + integrity=B"
}

並行場景：另一來源已修改: {
  FE -> BE: "PATCH（攜帶 integrity=B）"
  BE -> State: "讀取當前 integrity=C\n（被其他分頁改過）"
  BE -> BE: "校驗失敗 B ≠ C"
  BE -> FE: "409 Conflict"
  FE -> FE: "重新拉取最新資料"
  FE -> BE: "基於最新狀態重試\n（攜帶 integrity=C）"
}
```

::: warning 衝突處理
收到 `409 Conflict` 時，前端重新拉取伺服端最新狀態並基於最新基線重試，在並行編輯下保持資料一致。
:::

::: info 設計參考
中繼資料更新端點借鑑 [RFC 6902](https://datatracker.ietf.org/doc/html/rfc6902)（JSON Patch）的結構化修補思路；訊息修補則使用適配 JSONL 行式儲存的行索引定位。
:::

## 設定資料的增量 Patch 儲存

使用者偏好、擴充設定與預設參數同樣採用深度合併增量儲存，並附帶 integrity hash 衝突偵測；修改單一取樣參數時僅傳輸變更欄位。

## 延遲觸發機制

短時間內的連續小修改經防抖合併後再發往伺服端：

- 視窗期內的多次修改合併為單次 patch 請求。
- 連續編輯訊息時於停頓後觸發傳輸。
- 拖動設定滑桿時合併為一次最終寫入。

資料抵達伺服端後由[後端即時儲存](/zh-TW/operations/architecture/backend-storage)立即寫入磁碟。

## 與後端即時儲存的協作

增量同步與[後端即時儲存](/zh-TW/operations/architecture/backend-storage)構成完整持久化鏈路：

1. 前端擷取本機資料變更。
2. 防抖機制合併短時間內的連續修改。
3. 傳送攜帶快取 integrity UUID 的增量 patch 請求。
4. 前端透過[序列化聊天寫入流程](/zh-TW/operations/architecture/backend-storage#序列化聊天寫入)串行提交本機寫入任務。
5. 後端校驗 integrity、套用 patch、立即寫入磁碟並更新聊天狀態檔案。
6. 回傳新的 integrity UUID 供下次寫入使用。

::: tip 傳輸體積對比
在包含 500 條訊息的對話中編輯單條訊息時，全量覆蓋需傳輸約 2–5 MB，增量修補僅需傳輸約 1–2 KB。
:::

## 相關頁面

- [後端即時儲存](/zh-TW/operations/architecture/backend-storage)
- [改進總覽](/zh-TW/operations/architecture/overview)
