# 預設解耦

::: tip 分離提示詞預設與 API 連線設定
Luker 將聊天補全預設中的生成參數與連線欄位分類隔離，切換預設時僅更新提示詞與取樣參數，保持目前 API 接入點、金鑰與模型不變。
:::

## 問題背景

在 SillyTavern 中，聊天補全預設將兩類職責不同的設定混合儲存在同一物件內：

- **生成參數** —— 提示詞範本、提示詞順序、取樣參數與上下文長度。
- **連線欄位** —— API 位址、金鑰參照、模型名稱、代理設定與聊天補全來源。

混合儲存導致切換預設時容易覆蓋目前 API 接入點，分享預設前須手動剝離連線資訊，也使角色卡難以安全攜帶推薦預設。

## 欄位分類機制

Luker 將預設中的每個欄位歸類為連線欄位或生成參數欄位：

- **連線欄位** —— API 來源、自訂接入點 URL、模型名稱、反向代理位址與連線執行選項。
- **生成參數欄位** —— Temperature、Top-P、最大回覆 Token 數、提示詞清單與取樣參數。

```d2
direction: right

ST: "SillyTavern：耦合" {
  ST_PRESET: "聊天補全預設"
  ST_GEN: "生成參數\nTemperature / Top-P / ..."
  ST_CONN: "連線欄位\nAPI URL / Key / Model" {
    style.fill: "#ffebee"
    style.stroke: "#c62828"
  }
  SWITCH1: "切換預設"

  ST_PRESET -> ST_GEN
  ST_PRESET -> ST_CONN
  SWITCH1 -> ST_GEN: {style.stroke-dash: 3}
  SWITCH1 -> ST_CONN: "意外覆蓋" {style.stroke-dash: 3}
}

LK: "Luker：解耦" {
  LK_PRESET: "聊天補全預設"
  LK_CONN: "連線配置"
  LK_GEN: "只含生成參數"
  LK_CONN_F: "只含連線欄位" {
    style.fill: "#e8f5e9"
    style.stroke: "#2e7d32"
  }
  SWITCH2: "切換預設"
  SWITCH3: "切換連線"

  LK_PRESET -> LK_GEN
  LK_CONN -> LK_CONN_F
  SWITCH2 -> LK_GEN: {style.stroke-dash: 3}
  SWITCH3 -> LK_CONN_F: {style.stroke-dash: 3}
  SWITCH2 -- LK_CONN_F: "跳過連線欄位" {style.stroke-dash: 3}
}
```

## 切換預設時跳過連線欄位

切換預設時，載入器依欄位分類跳過全部連線欄位，僅套用生成參數，保持目前 API 連線原樣。

::: tip 連線欄位的生效時機
僅在**API 連線 → 連線設定檔**中明確切換設定檔時套用連線欄位；常規預設切換與角色卡綁定預設載入均跳過連線欄位。
:::

## 受影響的模組

### 預設載入

- 維護連線欄位與生成參數欄位分類表。
- 在預設切換與角色卡綁定載入時篩選排除連線欄位。
- 匯出預設時支援依需求包含或剔除連線欄位。

### 預設管理器

- 選擇器介面感知解耦狀態。
- 儲存時保持相容的預設 JSON 結構，載入時依分類篩選連線欄位。
- 為[角色卡綁定預設](/zh-TW/core/presets/card-bound)呈現專屬標記。

### 連線設定檔

- 獨立管理接入點、模型、代理、提示詞快取與函式呼叫開關。
- 切換連線設定檔時僅更新連線欄位，保持目前提示詞與取樣參數不變。
- 設定變更經增量 patch 儲存，詳見[增量同步](/zh-TW/operations/architecture/incremental-sync)。

## 與角色卡綁定預設的關係

預設解耦是[角色卡綁定預設](/zh-TW/core/presets/card-bound)的前置基礎：角色卡內嵌推薦提示詞與取樣參數後，載入角色卡時自動跳過連線欄位，保護目前使用者的 API 連線。

::: info 預設檔案相容性
預設 JSON 維持與 SillyTavern 相容的儲存格式，欄位篩選在載入階段完成，現有預設檔案無需遷移。
:::

## 相關頁面

- [角色卡綁定預設與人設](/zh-TW/core/presets/card-bound)
- [API 連線](/zh-TW/core/connections)
- [改進總覽](/zh-TW/operations/architecture/overview)
