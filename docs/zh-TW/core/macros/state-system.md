# 狀態系統

::: tip 狀態系統的作用
為 CardApp 與擴充功能提供依命名空間隔離的持久化狀態儲存，可附著於帳號、角色卡、聊天或預設，支援自動生命週期同步與依樓層回退。
:::

::: quick

## 第一步：選擇對應的狀態作用域 {#quick-scopes}

| 作用域 | 附著物件 | 常見用途 |
|---|---|---|
| **全域狀態** | 目前帳號 | 跨角色共用的擴充偏好設定 |
| **角色狀態** | 角色卡 | 長期摘要或跨對話角色進度 |
| **聊天狀態** | 單條聊天 | 依工作階段儲存的擴充快照資料 |
| **樓層狀態** | 聊天樓層與切換回覆 | 刪除訊息或切換回覆時自動回退的 CardApp 或外掛狀態 |
| **預設狀態** | 聊天補全預設 | 隨預設綁定的設定或執行階段中繼資料 |

## 第二步：在 CardApp 或擴充功能中讀寫狀態 {#quick-code}

需要隨刪除樓層與切換回覆自動回退時選用**樓層狀態**；僅需依對話儲存單份快照時選用**聊天狀態**。

### 支援分支回退的樓層狀態 {#quick-floor-state}

```js
const ctx = Luker.getContext();
const floorState = await ctx.createFloorState({ namespace: 'eldoria-status' });

// 透過 reducer 寫入，自動標記目前樓層與回覆分支
const writeRes = await floorState.update((current) => ({
  ...current,
  affinity: (current?.affinity ?? 0) + 5,
}));

// 讀取目前時間線上的生效狀態
const readRes = await floorState.get();
const affinity = readRes.ok ? (readRes.state?.affinity ?? 0) : 0;
```

### 單快照聊天狀態 {#quick-chat-state}

```js
const ctx = Luker.getContext();

// 原子讀改寫，自動處理並行衝突重試
await ctx.updateChatState('my-extension', (current = {}) => ({
  ...current,
  visits: (current.visits || 0) + 1,
}));

const { ok, state } = await ctx.getChatState('my-extension');
```

角色級、預設級與全域狀態介面參閱[擴充 API —— 聊天與狀態](/zh-TW/development/extension-api/chat-and-state)。

## 第三步：透過介面管理生命週期 {#quick-lifecycle}

在 Luker 介面中重新命名、備份或刪除角色卡、聊天與預設，附著狀態會自動同步移動、打包或清理，避免手工編輯底層狀態檔案。

## 驗證效果 {#quick-verify}

重新整理頁面後呼叫 `floorState.get()` 或 `ctx.getChatState(...)` 確認寫入值完整保留；採用樓層狀態時，刪除最新樓層或切換回覆後確認狀態已回退至對應分支。

:::

::: full

角色卡、聊天與預設均可儲存自訂狀態：CardApp 用於記錄好感度、任務進度與物品清單，擴充功能用於儲存每段聊天資料，與角色卡正文及聊天記錄分離儲存。

狀態依命名空間隔離，各擴充功能與 CardApp 僅讀寫自身資料。狀態在首次寫入時建立，隨所屬物件同步重新命名或刪除，並在服務重啟後保留。

```d2
direction: right

OBJ: "角色卡、聊天、預設" {
  MAIN: "物件自身的資料" {
    style.fill: "#e1f5ff"
  }
  NS1: "命名空間 A\n某個擴充功能的狀態"
  NS2: "命名空間 B\n某個 CardApp 的狀態"
}

READ: "擴充功能只讀寫自己的命名空間"
LIFE: "物件重新命名或刪除時\n狀態隨之移動或刪除"

OBJ -> READ
OBJ -> LIFE
```

## 狀態作用域

| 作用域 | 附著物件 | 常見用途 |
|---|---|---|
| 全域狀態 | 目前帳號 | 跨角色共用的擴充套件狀態資料 |
| 角色狀態 | 角色卡 | 記憶摘要、遊戲進度 |
| 聊天狀態 | 聊天 | 生成確認、擴充功能的每聊天資料 |
| 預設狀態 | 預設 | 預設層級設定或執行階段資料 |

Luker 統一管理狀態檔案的底層儲存結構，避免手動移動或編輯狀態檔案以防格式失配。

## 樓層狀態

一般聊天狀態每次整體覆寫；樓層狀態為每次寫入記錄所屬樓層與 swipe 索引。刪除訊息、編輯訊息或切換 swipe 時，Luker 回放仍有效的提交記錄，使外掛狀態與目前分支保持一致。

## 相關頁面

- [CardApp](/zh-TW/advanced/cardapp/) —— 角色卡內嵌應用系統
- [擴充 API](/zh-TW/development/extension-api/) —— 擴充功能開發介面
- [樓層狀態](/zh-TW/development/extension-api/chat-and-state#樓層狀態) —— 帶自動回復的聊天狀態開發參考
- [增量同步](/zh-TW/operations/architecture/incremental-sync) —— 聊天資料的增量儲存機制

:::
