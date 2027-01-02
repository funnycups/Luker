# 聊天與狀態

讀取聊天資料、發送和編輯訊息、持久化聊天中繼資料、按聊天 / 按角色 / 按使用者全域儲存狀態的相關 API。

## 聊天資料（唯讀）

以下屬性提供當前聊天的唯讀存取：

| 屬性 | 類型 | 說明 |
|------|------|------|
| `context.chat` | `ChatMessage[]` | 當前聊天訊息陣列 |
| `context.characters` | `Character[]` | 角色列表 |
| `context.groups` | `Group[]` | 群組列表 |
| `context.name1` | `string` | 使用者名稱 |
| `context.name2` | `string` | 角色名 |
| `context.characterId` | `number` | 當前角色 ID |
| `context.groupId` | `string` | 當前群組 ID |
| `context.chat_metadata` | `object` | 當前聊天的中繼資料 |
| `context.online_status` | `string` | API 連線狀態 |

## 在外掛請求中讀取聊天樓層

自行驅動 LLM 請求的外掛（多智能體編排、記憶圖整理、迭代重建等）需要把聊天歷史變成 prompt 訊息。不要自行遍歷 `context.chat`：

- **深度計算很容易出錯。** 帶 `minDepth` / `maxDepth` 的正則腳本期望的深度是從可用聊天的末尾起算（跳過系統樓層）。自行編寫的遍歷通常用陣列位置當深度——那是另一個數字。
- **裸 `.mes` 會漏掉正則。** 主聊天在文字進入模型前會把每個樓層均過一遍使用者的正則腳本。自行編寫的遍歷會把原始文字提供給 agent，而介面上看到的是改寫後的文字。

### readPluginFloors

```ts
context.readPluginFloors(options?: {
  fromSeq?: number,     // 聊天位置下界（1-based，含）
  toSeq?: number,       // 聊天位置上界（1-based，含）
  fromDepth?: number,   // 計算深度的下界（含）
  toDepth?: number,     // 計算深度的上界（含）
  roles?: string[],     // 預設 ['user', 'assistant']
}): FloorRecord[]
```

把當前聊天讀成可直接進 prompt 的樓層記錄。只遍歷 `context.chat` 一次，每個樓層均攜帶真實的「距末尾深度」經過一次外掛正則處理——腳本上的 `maxDepth` 在這裡和主聊天裡含義一致。

過濾器決定回傳哪些記錄；回傳的每條記錄始終帶有下面表格裡的全部欄位。預設角色白名單會排除系統樓層，與主聊天對它們的處理一致。傳 `roles: ['user', 'assistant', 'system']` 可以把它們加回來——這類記錄的 `depth` 為 `undefined`，因為系統樓層不在深度編號之內。

| 欄位 | 型別 | 說明 |
|------|------|------|
| `seq` | `number` | 聊天中的位置（1-based） |
| `sourceIndex` | `number` | `chat` 中的索引（0-based） |
| `depth` | `number \| undefined` | 從聊天末尾起算的深度（0-based），系統樓層被跳過；系統樓層的值為 `undefined` |
| `is_user` | `boolean` | 是否由使用者寫入 |
| `is_system` | `boolean` | 是否為系統訊息 |
| `mesRaw` | `string` | 原始 `.mes` 文字，未做任何處理 |
| `mesCooked` | `string` | 經過外掛正則處理後的文字 |

絕大多數場景應使用 `mesCooked`：注入定位跟隨作者身份（`is_user` → 使用者輸入規則，否則 AI 輸出規則），外掛作用域的正則腳本會在讀取時按該樓層的真實聊天深度套用。

### floorRecordToTaskMessage

```ts
context.floorRecordToTaskMessage(record: FloorRecord): {
  role: string,
  content: string,
  sourceFloorIndex: number,
}
```

把記錄轉換成可傳入 [`generateTask`](/zh-TW/development/extension-api/generation) 的 task message。role 由作者標記推導（先看 `is_user` → `'user'`，再看 `is_system` → `'system'`，否則 `'assistant'`），content 取 `mesCooked`。

```js
const ctx = Luker.getContext();

const taskMessages = [
    { role: 'system', content: 'Summarize the conversation so far.' },
    ...ctx.readPluginFloors({ roles: ['user', 'assistant', 'system'] })
        .map(ctx.floorRecordToTaskMessage),
];

const result = await ctx.generateTask({ taskMessages });
```

### 樓層來源標記

轉換後訊息上的 `sourceFloorIndex` 是一個來源標記：它告訴派發層這段文字已經由 `readPluginFloors` 完成正則處理，自身的正則 pass 會跳過這條訊息，避免腳本被套用第二次。

這份契約涵蓋：

- 讀 API 為其產出的每條訊息蓋上標記——呼叫端永遠不需要自行計算或維護這個欄位
- 派發層識別標記，原樣放行帶標記訊息，並在任何內容發往網路之前剝掉標記
- 外掛程式碼只負責傳遞帶標記的訊息（重排、過濾、嵌入更大的 payload）；標記在常規物件操作中自動保留

因此，無論陣列被派發多少次，每個樓層均只會經過一次正則處理。

### tool 載荷豁免

派發層的正則 pass 只處理 `role: 'user'` 或 `'assistant'` 且 content 為字串的訊息。工具流量（`tool_result` 等）一律不動。因此嵌入 tool JSON 的樓層文字保持 `readPluginFloors` 讀取時完成正則處理後的樣子——不會被二次套用，歷史經工具重放時也不會有重複處理的風險。

回應方向同樣無需任何操作：外掛請求回傳的助手正文由核心在 `generateTask` 內完成正則處理後才會 resolve，子代理輸出經工具結果重新進入 LLM 上下文時也走同一套處理。外掛側程式碼永遠不需要自行套用正則。

### 哪些正則規則應用在哪些位置

規則的訊息目標與暫時性檢視互相獨立。

**訊息目標**

- `placement` 收窄規則處理的訊息類型。沒有 placement 的規則只在帶有外掛回覆應用點時執行。
- `pluginLanes: ['request']` 規則作用於進入外掛請求的文字：樓層文字、外掛拼寫的訊息、世界資訊；至少需要一個 `placement`。
- `pluginLanes: ['reply']` 規則作用於外掛請求回傳的助手正文，`placement` 不參與這個位置。
- 兩個外掛應用點各為獨立文字，規則在兩者上各執行一次。

**暫時性**

- `promptOnly` 規則作用於主聊天傳送給模型的提示詞。
- `markdownOnly` 規則作用於聊天顯示。
- 至少有一個 placement、未勾選暫時性選項且不帶外掛應用點的規則會改寫儲存的聊天歷史本身，在訊息編輯或儲存時套用。只帶外掛應用點的規則不會。

外掛應用點、`promptOnly` 與 `markdownOnly` 互相獨立，每個已選擇的選項僅增加自己對應的處理。

面向使用者的說明見[正則規則作用範圍](/zh-TW/extensions/regex/scope)。

## 訊息 API

Luker 提供了統一的高層訊息操作 API。每個操作均為完整的一條龍流程：記憶體更新 + DOM 渲染 + 事件觸發 + 持久化。

### addMessages

```ts
addMessages(
 messages: ChatMessage | ChatMessage[],
 options?: { scroll?: boolean, silent?: boolean }
): Promise<number | number[]>
```

新增一條或多條訊息到聊天中。

- 自動 push 到 `chat[]`、渲染 DOM、觸發 `MESSAGE_SENT`/`MESSAGE_RECEIVED` 和 `MESSAGE_RENDERED` 事件、持久化到後端
- 傳入陣列時批次操作，只觸發一次持久化
- 回傳新訊息的索引（單條回傳 `number`，批次回傳 `number[]`）

```js
// 新增單條訊息
const index = await context.addMessages({
 name: 'System',
 mes: '這是一條系統訊息',
 is_system: true,
});

// 批次新增
const indices = await context.addMessages([
 { name: 'User', mes: '你好', is_user: true },
 { name: 'Assistant', mes: '你好！有什麼可以幫你的？', is_user: false },
]);
```

### updateMessages

```ts
updateMessages(
 updates: { index: number, patch: object } | { index: number, patch: object }[],
 options?: { rerender?: boolean, silent?: boolean }
): Promise<void>
```

更新一條或多條訊息的內容並持久化。

- `patch` 物件的欄位會合併到 `chat[index]` 中
- 自動重新渲染 DOM、觸發 `MESSAGE_EDITED` 和 `MESSAGE_UPDATED` 事件、透過 RFC 6902 增量持久化
- 批次操作時合併為一次持久化呼叫

```js
// 更新單條訊息
await context.updateMessages({
 index: 4,
 patch: { mes: '修改後的內容' },
});

// 批次更新
await context.updateMessages([
 { index: 3, patch: { mes: '新內容 A' } },
 { index: 5, patch: { mes: '新內容 B', extra: { model: 'gpt-4o' } } },
]);
```

### deleteMessages

```ts
deleteMessages(
 index: number | number[],
 options?: { swipe?: number, silent?: boolean }
): Promise<ChatMessage | ChatMessage[]>
```

刪除一條或多條訊息。

- 自動從 `chat[]` 移除、清理 DOM、觸發 `MESSAGE_DELETED` 事件、透過 RFC 6902 增量持久化
- 批次刪除時自動處理索引偏移
- 指定 `swipe` 選項時，只刪除該訊息的特定 swipe 而非整條訊息
- 回傳被刪除的訊息物件

```js
// 刪除單條訊息
const deleted = await context.deleteMessages(5);

// 批次刪除
const deletedList = await context.deleteMessages([3, 5, 7]);

// 只刪除特定 swipe
await context.deleteMessages(5, { swipe: 2 });
```

### getMessage

```ts
getMessage(index: number): Readonly<ChatMessage> | null
```

取得指定索引的訊息（唯讀）。回傳一個 Proxy 物件，嘗試修改屬性會拋出錯誤並引導使用 `updateMessages()`。

### getMessageCount

```ts
getMessageCount(): number
```

回傳當前聊天的訊息總數。

### sendTextareaMessage

```ts
sendTextareaMessage(): Promise<void>
```

像「使用者在訊息文字框裡打了字然後按了傳送」一樣，程式化觸發使用者側傳送管道。會傳送文字框中現有內容（先用 `$('#send_textarea').val(...)` 寫入內容），然後執行標準生成流程。傳送完成時解析。

---

::: warning 已棄用的底層 API
以下函式仍然可用但已標記為 deprecated，外掛開發者應使用上述統一 API：

- `addOneMessage()` → 使用 `addMessages()`
- `deleteLastMessage()` → 使用 `deleteMessages(chat.length - 1)`
- `deleteMessage()` → 使用 `deleteMessages()`
- `updateMessageBlock()` → 使用 `updateMessages()`
- `patchChatMessages()` → 底層 RFC 6902 傳輸層，使用 `updateMessages()` / `deleteMessages()`
- `appendChatMessages()` → 底層追加傳輸層，使用 `addMessages()`
:::

## 聊天持久化

### saveChatMetadata

```ts
saveChatMetadata(withMetadata?: object): Promise<boolean>
```

儲存聊天中繼資料。如果傳入 `withMetadata`，會先合併到 `chat_metadata` 再儲存。

## 聊天狀態

聊天狀態是 Luker 新增的聊天綁定狀態機制，讓外掛可以將結構化資料綁定到特定聊天，而不是寫入 `chat_metadata`。

### getChatState

```ts
getChatState(
  namespace: string,
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, state: object | null }
  | { ok: false, state: null, reason: string, hint: string }
>
```

讀取指定命名空間的聊天狀態。成功時回傳 `{ok: true, state}`，其中 `state` 是儲存的值，命名空間無資料時為 `null`。失敗時回傳 `{ok: false, state: null, reason, hint}` —— 見下方[錯誤原因](#錯誤原因)。

- `namespace`：外掛的唯一識別碼，建議使用外掛名
- `target`：可選，指定目標聊天（用於跨聊天讀取，如分支場景）

### getChatStateBatch

```ts
getChatStateBatch(
  namespaces: string[],
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: object | null }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

批次讀取多個命名空間的聊天狀態。成功時回傳 `{ok: true, results}`，其中 `results` 是以命名空間為鍵的 `Map`，每筆條目本身是 `{ok: true, state}`，缺失的命名空間對應 `{ok: true, state: null}`。失敗（無作用聊天、傳輸錯誤、HTTP 錯誤）時回傳 `{ok: false, results: <空 Map>, reason, hint}`。

### updateChatState

```ts
updateChatState(
  namespace: string,
  updater: (current: any) => any,
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, state: object | null, updated: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**推薦的讀-改-寫方式。** `updater` 函數接收當前狀態，回傳新狀態。系統會自動處理並行衝突（預設對 `CONFLICT` 重試一次）。成功時回傳 `{ok: true, state, updated}`，當 reducer 回傳 `null`/`undefined` 或未產生 diff 時 `updated` 為 `false`。失敗時回傳 `{ok: false, reason, hint}` —— 見下方[錯誤原因](#錯誤原因)。該函式永不拋出；reducer 內部拋出的例外會被捕獲並以 `reason: 'VALIDATION_ARGS'` 形式回報。

```js
await context.updateChatState('my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteChatState

```ts
deleteChatState(
  namespace: string,
  options?: { target?: ChatTarget }
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

刪除指定命名空間的聊天狀態。成功時回傳 `{ok: true}`；失敗時回傳 `{ok: false, reason, hint}` —— 見下方[錯誤原因](#錯誤原因)。

### listChatStateNamespaces

```ts
listChatStateNamespaces(
  options?: { target?: ChatTarget }
): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

透過 `POST /api/chats/state/list` 列舉目前聊天（或指定聊天）已持久化的全部狀態命名空間。成功時回傳依字典序排序的 `namespaces` 陣列，失敗時回傳 `{ ok: false, namespaces: [], reason, hint }`。

### invalidateChatStateCache

```ts
invalidateChatStateCache(
  options?: { target?: ChatTarget | null, namespaces?: string[] | null }
): Promise<void>
```

清除聊天狀態的用戶端讀取快取並遞增在途請求代次，使後續 `getChatState()` 與 `getChatStateBatch()` 從 `/api/chats/state/get` 重新取得最新資料。省略 `target` 時作用於目前活躍聊天；同時省略 `target` 與 `namespaces` 時清空全部聊天狀態快取。

### 最佳實踐

- 使用 `updateChatState()` 進行讀-改-寫，而非手動鏈式呼叫 `getChatState()` + `patchChatState()`
- 保持 payload 為可 JSON 序列化的純物件
- 處理 `ok: false` 回傳值，保持外掛 UI 的彈性 —— 依 `reason` 分支處理，不要翻譯 `hint`（見[錯誤原因](#錯誤原因)）
- 對於大型外掛資料，優先使用聊天狀態而非 `chat_metadata`
- 若狀態需要隨 swipe、刪訊息、切換聊天自動跟進，請使用 [樓層狀態](#樓層狀態)，而不是在 `updateChatState` 之上自行編寫對帳邏輯

### 錯誤原因

每次寫入失敗均會回傳 `{ok: false, reason, hint}`。可能的 `reason` 值：

| Reason | 觸發時機 | 建議處理 |
|---|---|---|
| `VALIDATION_ARGS` | 參數錯誤（命名空間為空、updater 非函式、reducer 拋錯） | 修正呼叫端 —— 這是程式碼 bug |
| `VALIDATION_TARGET` | 無作用聊天 | 靜默跳過寫入，等使用者打開聊天後再試 |
| `VALIDATION_COMMIT` | 僅樓層狀態：override 違反單調性、提交結構非法、floor 越界 | 呼叫端的 `floor` 參數有誤，重新計算後再發 |
| `INSTANCE_DESTROYED` | 樓層狀態實例已被銷毀 | 重新載入聊天或重建實例 |
| `CONFLICT` | 重試後仍是 HTTP 409 | 重新讀取當前狀態後再試 |
| `HTTP_ERROR` | 其他非 2xx 回應 | 檢查 `hint` 中的狀態碼，可向使用者彈 toast |
| `TRANSPORT_ERROR` | fetch 拋錯（網路、CORS、abort） | 重試或向使用者顯示網路錯誤 |
| `REPLAY_BROKEN` | 僅樓層狀態：日誌重放失敗且復原也失敗 | 資料無法復原，建議使用者重置後重建 |
| `LOG_WRITE_FAILED` | 僅樓層狀態：私有日誌寫入被拒 | 與 `hint` 中嵌入的底層聊天狀態失敗原因相同 |

`hint` 欄位是英文、不超過 120 字元的可操作診斷資訊。它不會被在地化 —— 面向使用者的在地化文案請依 `reason` 切換，而不是翻譯 `hint`。

範例：

```js
const result = await context.updateChatState('my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('儲存時與其他寫入衝突，請重試。'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('無法連線伺服器，變更未儲存。'));
            break;
        case 'VALIDATION_TARGET':
            // 無作用聊天；靜默跳過。
            break;
        default:
            console.warn('[my-ext] 儲存失敗：', result.reason, result.hint);
    }
    return;
}
```

## 樓層狀態

樓層狀態在聊天狀態之上加了一層薄封裝：每次寫入均會附帶聊天尾端的位置（樓層索引 + swipe 編號）記入日誌，聊天結構變化時自動重播倖存提交。需要讓狀態跟著 swipe、刪訊息、切換聊天而不必手動對帳的外掛或 CardApp，應該使用這套 API，而不是直接呼叫 `updateChatState`。

### 運作方式

一個樓層狀態實例獨佔一個聊天狀態命名空間（`<ns>`）以及一份私有提交日誌（`<ns>__floor_log`）。所有寫入均透過實例的 `update` 方法進入：它讀取目前狀態、執行你的 reducer、計算差異、把差異寫入業務命名空間並追加一筆提交。每個實例建立時會註冊到 `floor-state.js` 內部的實例表；聊天結構發生變化時，core 程式碼會先把所有已註冊實例同步推平到對應的處理器，**然後**才觸發對應的 `eventSource` 事件通知插件訂閱者——任何插件在監聽器裡讀取樓層狀態均能看到已經 settle 完的資料。結構性轉換包括：

- `CHAT_CHANGED`——切換到新聊天，依這份聊天的日誌重建資料
- `MESSAGE_SWIPED`——使用者切換 swipe，依新的作用 swipe 重建資料
- `MESSAGE_DELETED`——聊天被截短，丟棄樓層超出新長度的提交後重建
- `MESSAGE_SWIPE_DELETED`——聊天尾端某個 swipe 被刪除，該樓層的提交重新編號後重建

每筆提交存的是「提交當下 materialized 狀態 → 下一份狀態」的增量 diff。重建依寫入順序遍歷所有提交，丟棄 `(floor, swipeId)` 已不在當前作用 swipe 上的提交，然後把倖存的 patch 依序套用在 `{}` 上。刪除事件均只發生在尾端——`MESSAGE_DELETED` 只截尾端、`MESSAGE_SWIPE_DELETED` 也只在聊天尾端觸發——所以作用路徑上的倖存提交始終是連續的鏈，增量 patch 正確組合。

### createFloorState

```ts
createFloorState(options: { namespace: string }): Promise<FloorStateInstance>
```

在外掛或 CardApp 裡使用 `getContext().createFloorState({ namespace })`。每個實例綁定一個命名空間；若業務狀態分多塊，請建立多個實例。

所有執行寫入的實例方法（`update`、`patch`、`reset`、`destroy({ purge: true })`）與讀取方法（`get`）皆回傳一個結果物件 —— 它們永不拋出。檢查 `result.ok` 並依 `result.reason` 切換處理失敗模式，見[錯誤原因](#錯誤原因-1)。

```js
const ctx = Luker.getContext();
const fs = await ctx.createFloorState({ namespace: 'my-plugin' });

// 推薦：reducer 風格寫入。reducer 收到目前狀態、回傳下一份狀態，差異自動算完並提交。
// 成功時回傳 {ok: true, updated}，失敗時回傳 {ok: false, reason, hint}。
const writeResult = await fs.update((current) => ({ ...current, score: 10 }));
if (!writeResult.ok) {
    console.warn('[my-plugin] 樓層寫入失敗：', writeResult.reason, writeResult.hint);
}
await fs.update((current) => ({ ...current, level: (current?.level ?? 0) + 1 }));
await fs.update((current) => {
    const { temp, ...rest } = current ?? {};
    return rest;
});

// 讀取目前狀態。成功時回傳 {ok: true, state}，失敗時回傳 {ok: false, state: null, reason, hint}。
const readResult = await fs.get();
const state = readResult.ok ? readResult.state : null;

// 在讀取前等待重建或寫入完成：
await fs.ready();

// 從註冊表移除（極少需要，實例通常與頁面同壽）：
fs.destroy();

// 抹除該命名空間的狀態並從註冊表移除。回傳 {ok, reason?, hint?}。
await fs.destroy({ purge: true });
```

::: warning
reducer 必須回傳普通物件。回傳陣列、基本型別、`null`、`undefined` 一律視作「無變化」，呼叫直接回傳 `{ok: true, updated: false}`（不寫入）。
:::

::: warning 行為變更（2026-06-28）
`fs.update` reducer 內部拋出的例外現在會被捕獲並以 `{ok: false, reason: 'VALIDATION_ARGS', hint: 'reducer threw: ...'}` 形式回傳，而不再向上冒泡。原本依賴例外拋出的外掛程式碼需要改為檢查 `result.ok` 與 `result.hint`。
:::

### readFloorStateSnapshot

```ts
readFloorStateSnapshot(options: { namespace: string }): Promise<
    | { ok: true, state: object | null }
    | { ok: false, state: null, reason: string, hint?: string }
>
```

取得目前聊天指定樓層狀態命名空間的純唯讀快照。該函式讀取 `<namespace>__floor_log` 並在記憶體中依目前聊天的作用 swipe 回放倖存提交。

- 提交日誌為空時回傳 `{ ok: true, state: null }`。
- 失敗時回傳 `{ ok: false, state: null, reason, hint? }`，`reason` 取值來自 `STATE_ERROR_REASONS`，涵蓋 `VALIDATION_ARGS`、無作用聊天或讀取期間打開、重新載入聊天時的 `VALIDATION_TARGET`、`REPLAY_BROKEN`、`TRANSPORT_ERROR` 與 `HTTP_ERROR`。

```js
const ctx = Luker.getContext();
const snap = await ctx.readFloorStateSnapshot({ namespace: 'my-plugin' });
if (snap.ok) {
    console.log('Current floor state:', snap.state);
}
```

### 整盤替換日誌（匯入 / 重建）

`update` 與 `patch` 均為 append-only——每次呼叫均在現有歷史末尾追加一筆提交。當你需要整盤替換歷史（匯入備份、從聊天重建、重置到已知基線）時，請用 `reset(commits)`：

```js
// 用這組提交原子性替換整段日誌。
const result = await fs.reset([
    { floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/intro', value: '...' }] },
    { floor: 3, swipeId: 0, patches: [{ op: 'add', path: '/scene', value: '...' }] },
]);
if (!result.ok) {
    // result.reason 是 VALIDATION_ARGS / VALIDATION_COMMIT / LOG_WRITE_FAILED / ... 之一
    // 校驗失敗（提交結構非法、floor 越出目前聊天範圍）或底層寫被拒，日誌保持原狀。
    console.warn('[my-plugin] reset 被拒絕：', result.reason, result.hint);
}

// 傳空陣列等於清空日誌。
await fs.reset([]);
```

每筆提交均依 `patch` 同樣的結構校驗（`floor` 與 `swipeId` 是非負整數、`patches` 是非空陣列），外加 `floor < chat.length` 的範圍檢查。任一筆不合規即整批拒絕——日誌絕不會落到「半合規」狀態。沒有獨立的 data 命名空間要同步：下一次 `get()` 會按新日誌重新重放，行程內 cache 自動失效。

### 把狀態掛到非尾端的樓層

`update` 接受一個可選的第二參數 `{ floor, swipeId? }`，用來把這次提交顯式掛到指定樓層，而不是聊天尾端。常見場景是「滯後寫入」——例如記憶擴充功能在使用者設定「最後 N 層不參與生成」時，需要把摘要掛到 `chat.length - N` 而不是目前最新樓層。

```js
// 只指定 floor：swipeId 自動取 chat[floor].swipe_id
await fs.update(
    (current) => ({ ...current, summaries: { ...(current?.summaries ?? {}), 0: '...' } }),
    { floor: targetFloor },
);

// 同時指定 floor + swipeId（用於回填某條具體 swipe 上的狀態）
await fs.update((current) => nextState, { floor: targetFloor, swipeId: 0 });
```

不傳 `options` 時依聊天尾端推斷。`floor` 必須是目前 `chat` 的有效索引（`0 <= floor < chat.length`），越界、負數、非整數、負 `swipeId` 均會被拒絕並回傳 `{ok: false, reason: 'VALIDATION_COMMIT', hint}`，避免悄無聲息地把狀態錯掛到不存在的樓層。

::: tip
覆寫只影響這條提交在日誌中的標籤——`MESSAGE_DELETED` 仍依 floor 截斷，`MESSAGE_SWIPE_DELETED` 仍依 （floor， swipeId） 重新編號。重建順序由日誌的寫入順序決定，指定較小的 `floor` 不會讓該提交提前執行。
:::

### 進階：預先算好的 patch

如果已持有一份針對目前 materialized 狀態的增量 RFC 6902 diff——例如基於效能考量自行計算了 diff、或正在執行一次性遷移——可以呼叫 `instance.patch(operations, options?)` 直接追加。operations 必須是 `buildObjectPatchOperationsAsync(prev, next)` 形式的增量 diff，prev 取自 `await fs.get()`；不能傳「整盤覆寫」式的 snapshot patch，因為重建假設每筆提交的 patch 與前面倖存提交的 patch 依序組合。

其他場景一律使用 `update`——它會計算所需的 diff。

### buildObjectPatchOperationsAsync

```ts
context.buildObjectPatchOperationsAsync(
    previousState: object,
    nextState: object,
    options?: object,
): Promise<RFC6902Operation[]>
```

驅動 Luker patch-first 持久化的 diff 引擎。回傳把 `previousState` 變成 `nextState` 的最小 RFC 6902 操作。需要向 `instance.patch()` 提供預先計算好的 diff 時使用。同一個引擎內部驅動聊天持久化、聊天狀態、樓層狀態、預設狀態——直接呼叫它能讓外掛程式加入同一份增量儲存管道。

### 何時需要 `await ready()`

結構性轉換由 core 在對應 `eventSource` 事件觸發**之前**同步推平。所以外掛在 `MESSAGE_DELETED` / `MESSAGE_SWIPED` / `MESSAGE_SWIPE_DELETED` / `CHAT_CHANGED` / `CHAT_BRANCH_CREATED` 監聽器裡讀樓層狀態時，看到的一定是已 settle 完的資料，**不需要** `ready()`。

`ready()` 現在主要用於跟可能並發的 `update` / `patch` in-flight 寫入串行化。沒有重建或寫入進行時，這個 Promise 會立即解析，開銷可以忽略。

### 約定

- 一個命名空間一個主人。不要在同一個命名空間同時使用 `updateChatState(ns, ...)` 與 `floorState.update(...)`——重建時會把直接寫入的部分覆蓋掉。
- 命名空間結尾為 `__floor_log` 的字串保留給樓層狀態的私有日誌，請勿佔用。
- reducer 必須回傳普通物件。陣列、基本型別、`null`、`undefined` 一律忽略。

### 參考

- `createFloorState({ namespace })`——非同步工廠，回傳凍結的實例。
- `instance.update(reducer, options?): Promise<{ok: true, updated: boolean} | {ok: false, reason, hint}>`——讀—改—寫；reducer 收到目前狀態、回傳下一份狀態，差異自動計算並提交。可選的 `options = { floor, swipeId? }` 把提交掛到指定樓層而非聊天尾端。**這是建議的寫入 API。**
- `instance.patch(operations, options?): Promise<{ok: true, updated: boolean} | {ok: false, reason, hint}>`——進階：追加一筆「已自行計算好 patch」的提交。operations 必須是相對 `await instance.get()` 的增量 RFC 6902 diff（`buildObjectPatchOperationsAsync(prev, next)`），不能是整盤覆寫式 snapshot。`options` 與 `update` 相同。
- `instance.reset(commits): Promise<{ok: true} | {ok: false, reason, hint}>`——原子性整盤替換日誌為給定提交清單。用於匯入 / 重建 / 重置類工作流。每筆提交均會被校驗，任意一筆結構非法或 `floor` 越界，整批拒絕。
- `instance.get(): Promise<{ok: true, state} | {ok: false, state: null, reason, hint}>`——讀取目前 materialized 狀態。按需對日誌做重放（以目前 swipe map 為準），不讀獨立的 data 命名空間。
- `instance.ready(): Promise<void>`——所有飛行中寫入完成時解析。
- `instance.destroy(options?): Promise<{ok: true} | {ok: false, reason, hint}>`——從註冊表移除實例。傳 `{ purge: true }` 時同時把該命名空間的狀態從磁碟抹除（用於永久重置 / 抹除場景）。不帶 `purge` 呼叫時，同步的註銷路徑也回傳結果物件以保持一致。
- `invalidateFloorStateCache(namespace?)`——無損清空指定命名空間的記憶體重放快取與對應聊天狀態讀取快取，省略時清空全部活躍樓層狀態實例，下次呼叫 `instance.get()` 時從伺服端重新讀取並重放。

### 錯誤原因

每次寫入失敗均會回傳 `{ok: false, reason, hint}`。可能的 `reason` 值：

| Reason | 觸發時機 | 建議處理 |
|---|---|---|
| `VALIDATION_ARGS` | 參數錯誤（命名空間為空、updater 非函式、reducer 拋錯） | 修正呼叫端 —— 這是程式碼 bug |
| `VALIDATION_TARGET` | 無作用聊天，或操作完成前打開、重新載入了聊天。已送出的寫入仍會在原聊天中完成 | 靜默跳過寫入；無作用聊天時，等使用者打開聊天後再試 |
| `VALIDATION_COMMIT` | 僅樓層狀態：override 違反單調性、提交結構非法、floor 越界 | 呼叫端的 `floor` 參數有誤，重新計算後再發 |
| `INSTANCE_DESTROYED` | 樓層狀態實例已被銷毀 | 重新載入聊天或重建實例 |
| `CONFLICT` | 重試後仍是 HTTP 409 | 重新讀取當前狀態後再試 |
| `HTTP_ERROR` | 其他非 2xx 回應 | 檢查 `hint` 中的狀態碼，可向使用者彈 toast |
| `TRANSPORT_ERROR` | fetch 拋錯（網路、CORS、abort） | 重試或向使用者顯示網路錯誤 |
| `REPLAY_BROKEN` | 僅樓層狀態：日誌重放失敗且復原也失敗 | 資料無法復原，建議使用者重置後重建 |
| `LOG_WRITE_FAILED` | 僅樓層狀態：私有日誌寫入被拒 | 與 `hint` 中嵌入的底層聊天狀態失敗原因相同 |

`hint` 欄位是英文、不超過 120 字元的可操作診斷資訊。它不會被在地化 —— 面向使用者的在地化文案請依 `reason` 切換，而不是翻譯 `hint`。

範例：

```js
const result = await fs.update((cur) => ({ ...cur, score: (cur?.score ?? 0) + 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('儲存時與其他寫入衝突，請重試。'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('無法連線伺服器，變更未儲存。'));
            break;
        case 'REPLAY_BROKEN':
            toastr.error(t('樓層狀態日誌無法復原，請重置後重建。'));
            break;
        case 'INSTANCE_DESTROYED':
            // 實例已被銷毀，如仍需使用請用 createFloorState() 重建。
            break;
        default:
            console.warn('[my-ext] 樓層寫入失敗：', result.reason, result.hint);
    }
    return;
}
```

### resolveChatStateTarget

```ts
context.resolveChatStateTarget(target?: { chatId?: string, characterId?: number | string } | null): { chatId: string, characterId: number | string } | null
```

把 chat-state target 描述符按當前活躍聊天做歸一化。傳 `null`（或省略）可取得目前聊天的 `{ chatId, characterId }`；傳部分物件則用提供的欄位覆寫，另一欄位從活躍狀態填補。沒有活躍聊天且 `target` 缺 `chatId` 時回傳 `null`。

實作「預設跟隨活躍聊天但允許程式化指定目標」的儲存層時使用（例如 floor-state、chat-state API）。

## 角色狀態

角色狀態是綁定到角色卡本身的持久化儲存，在該角色的所有聊天之間共享。與聊天狀態（僅在單個聊天內有效）不同，角色狀態適合儲存跨聊天的角色級別設定。

::: warning 行為變更（2026-06-28）
角色狀態 API 在 HTTP 失敗時不再拋出例外，改為回傳 `{ok, state, reason, hint}` 結果物件（與聊天狀態一致）。如果你的外掛原本寫了 `try { await ctx.getCharacterState(...) } catch (e) { ... }`，請改用 `if (!result.ok) { ... }`。
:::

### getCharacterState

```ts
getCharacterState(
  avatar: string,
  namespace: string,
): Promise<
  | { ok: true, state: any }
  | { ok: false, state: null, reason: string, hint: string }
>
```

讀取指定 avatar 與命名空間下的角色狀態。成功時回傳 `{ok: true, state}`，其中 `state` 是儲存的值，命名空間無資料時為 `null`。失敗時回傳 `{ok: false, state: null, reason, hint}` —— 見下方[錯誤原因](#錯誤原因-2)。

| 參數 | 說明 |
|------|------|
| `avatar` | 角色頭像檔案名（例如 `'tavernkeeper.png'`） |
| `namespace` | 儲存命名空間，通常使用外掛名稱（例如 `'my-extension'`） |

### getCharacterStateBatch

```ts
getCharacterStateBatch(
  avatar: string,
  namespaces: string[],
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: any }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

單次請求批次讀取多個角色狀態命名空間。成功時回傳 `{ok: true, results}`，其中 `results` 是以命名空間為鍵的 `Map`，每筆條目本身是 `{ok: true, state}`，缺失的命名空間對應 `{ok: true, state: null}`。失敗時回傳 `{ok: false, results: <空 Map>, reason, hint}`。

### setCharacterState

```ts
setCharacterState(
  avatar: string,
  namespace: string,
  data: any,
): Promise<
  | { ok: true, state: any }
  | { ok: false, reason: string, hint: string }
>
```

以整份覆寫的方式在指定命名空間下寫入角色狀態。傳 `null` 作為 `data` 可以刪除該命名空間的狀態。非平凡負載請優先用 `updateCharacterState` —— `setCharacterState` 每次均會傳輸整份文件。成功時回傳 `{ok: true, state}` 回顯儲存的值；失敗時回傳 `{ok: false, reason, hint}`。

| 參數 | 說明 |
|------|------|
| `avatar` | 角色頭像檔案名 |
| `namespace` | 儲存命名空間 |
| `data` | 要儲存的資料（任意可序列化物件），傳 `null` 刪除 |

### updateCharacterState

```ts
updateCharacterState(
  avatar: string,
  namespace: string,
  updater: (currentState: object, meta: { attempt: number, avatar: string, namespace: string })
    => object | null | undefined | Promise<object | null | undefined>,
  options?: { maxOperations?: number, maxRetries?: number, asyncDiff?: boolean },
): Promise<
  | { ok: true, state: object | null, updated: boolean, created?: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**推薦的讀—改—寫介面。** `updater` 取得目前狀態（不存在時為 `{}`），回傳下一份狀態。系統在內部自動計算最小增量 patch，只有變化的部分會被傳輸。回傳 `null` / `undefined` 視為「無變更」。409 衝突（並行改動）會自動重試；重試預算由 `options.maxRetries` 控制（預設 1）。該函式永不拋出；reducer 內部拋出的例外會被捕獲並以 `reason: 'VALIDATION_ARGS'` 形式回報。

```js
await context.updateCharacterState(character.avatar, 'my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteCharacterState

```ts
deleteCharacterState(
  avatar: string,
  namespace: string,
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

刪除指定命名空間的角色狀態。冪等 —— 狀態不存在時也會成功回傳。語意等價於 `setCharacterState(avatar, namespace, null)`，提供給希望使用顯式刪除動詞的呼叫端。成功時回傳 `{ok: true}`，失敗時回傳 `{ok: false, reason, hint}`。

### listCharacterStateNamespaces

```ts
listCharacterStateNamespaces(
  avatar: string,
): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

透過 `POST /api/characters/state/list` 列舉指定角色卡已持久化的全部狀態命名空間。成功時回傳依字典序排序的 `namespaces` 陣列，失敗時回傳 `{ ok: false, namespaces: [], reason, hint }`。

### 最佳實踐

- 優先用 `updateCharacterState()`，不要手動串 `getCharacterState()` + `setCharacterState()` —— helper 只發 diff，並替你處理 409 重試。
- `setCharacterState()` 只用於首次初始化或確實想整份替換狀態的場景。
- 負載保持為可 JSON 序列化的普通物件；頂層陣列或基本型別不支援。
- 檢查 `result.ok` 並依 `result.reason` 切換處理 —— 這些 API 不再在 HTTP 失敗時拋出例外（見上方行為變更與[錯誤原因](#錯誤原因-2)）。

### 錯誤原因

每次寫入失敗均會回傳 `{ok: false, reason, hint}`。可能的 `reason` 值：

| Reason | 觸發時機 | 建議處理 |
|---|---|---|
| `VALIDATION_ARGS` | 參數錯誤（avatar / 命名空間為空、updater 非函式、reducer 拋錯） | 修正呼叫端 —— 這是程式碼 bug |
| `VALIDATION_TARGET` | 無作用聊天（僅聊天狀態；角色狀態寫入不需要作用聊天） | 靜默跳過寫入，等使用者打開聊天後再試 |
| `VALIDATION_COMMIT` | 僅樓層狀態：override 違反單調性、提交結構非法、floor 越界 | 呼叫端的 `floor` 參數有誤，重新計算後再發 |
| `INSTANCE_DESTROYED` | 樓層狀態實例已被銷毀 | 重新載入聊天或重建實例 |
| `CONFLICT` | 重試後仍是 HTTP 409 | 重新讀取當前狀態後再試 |
| `HTTP_ERROR` | 其他非 2xx 回應 | 檢查 `hint` 中的狀態碼，可向使用者彈 toast |
| `TRANSPORT_ERROR` | fetch 拋錯（網路、CORS、abort） | 重試或向使用者顯示網路錯誤 |
| `REPLAY_BROKEN` | 僅樓層狀態：日誌重放失敗且復原也失敗 | 資料無法復原，建議使用者重置後重建 |
| `LOG_WRITE_FAILED` | 僅樓層狀態：私有日誌寫入被拒 | 與 `hint` 中嵌入的底層聊天狀態失敗原因相同 |

`hint` 欄位是英文、不超過 120 字元的可操作診斷資訊。它不會被在地化 —— 面向使用者的在地化文案請依 `reason` 切換，而不是翻譯 `hint`。

範例：

```js
const result = await context.updateCharacterState(character.avatar, 'my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('儲存時與其他寫入衝突，請重試。'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('無法連線伺服器，變更未儲存。'));
            break;
        case 'VALIDATION_ARGS':
            // 程式碼 bug —— avatar/命名空間為空或 reducer 拋錯。
            console.error('[my-ext] 參數錯誤：', result.hint);
            break;
        default:
            console.warn('[my-ext] 儲存失敗：', result.reason, result.hint);
    }
    return;
}
```

### 角色狀態 vs 聊天狀態

| | 角色狀態 | 聊天狀態 |
|------|------|------|
| 作用範圍 | 綁定到角色卡，所有聊天共享 | 綁定到單個聊天 |
| 典型用途 | 角色級別的外掛設定、CardApp 應用狀態 | 聊天內的臨時資料、對話上下文 |
| API | `getCharacterState` / `getCharacterStateBatch` / `setCharacterState` / `updateCharacterState` / `deleteCharacterState` | `getChatState` / `getChatStateBatch` / `updateChatState` / `deleteChatState` |
| 儲存位置 | 角色卡 JSON 檔案 | 聊天中繼資料 |

## 全域狀態

全域狀態依當前已驗證使用者帳號隔離持久化儲存，獨立於 `settings.json` 保存，在目前使用者的全部角色與聊天之間共享，適合存放外掛全域設定、跨角色索引、工作台配置與結構化文件。

以下用戶端輔助函式均在 Layer 1 的 `public/scripts/extensions.js`、Layer 2 的 `globalThis.lukerContext` 與 Layer 3 的 `Luker.getContext()` 一致暴露。

### 命名空間規則

全域狀態的命名空間為保留大小寫、去除前後空白後的非空字串。校驗分為用戶端與伺服端兩層：

- **用戶端校驗，失敗回傳 `reason: 'VALIDATION_ARGS'`：** 拒絕非字串值、`.trim()` 後為空的字串，以及包含 `/`、`\`、`..`、`\0`、以 `.` 開頭或含 ASCII 控制字元 `\x00-\x1f`、`\x7f` 的命名空間。
- **伺服端校驗，回傳 HTTP 400，用戶端映射為 `reason: 'HTTP_ERROR'`：** 在上述檢查之外，透過 `assertSafeRepoNameShape` 額外拒絕以 `.json` 或 `.jsonl` 結尾以及包含檔名不安全字元如 `<`、`>`、`:`、`"`、`|`、`?`、`*` 的命名空間；寫入路由 `/api/state/set` 與 `/api/state/patch` 還透過 `assertSafeRepoName` 限制 UTF-8 編碼長度不超過 128 位元組，讀取與刪除路由仍允許存取超過該長度的既有命名空間。

### getGlobalState

```ts
getGlobalState(
  namespace: string,
): Promise<
  | { ok: true, state: object | null }
  | { ok: false, state: null, reason: string, hint: string }
>
```

經由瀏覽器 HTTP 資源快取與 `GET /api/state/get` 讀取指定命名空間的全域狀態。成功時回傳 `{ok: true, state}`，其中 `state` 為已儲存的物件，命名空間無資料時為 `null`。失敗時回傳 `{ok: false, state: null, reason, hint}` —— 見下方[錯誤原因](#錯誤原因-3)。

| 參數 | 說明 |
|------|------|
| `namespace` | 保留大小寫的儲存命名空間，通常使用外掛識別碼，如 `'my-extension'` |

### getGlobalStateBatch

```ts
getGlobalStateBatch(
  namespaces: string[],
): Promise<
  | { ok: true, results: Map<string, { ok: true, state: object | null }> }
  | { ok: false, results: Map<string, never>, reason: string, hint: string }
>
```

經由已快取的 `GET /api/state/get` 路徑並發讀取多個去重後的全域狀態命名空間。傳入的命名空間會去除前後空白並去重；空陣列會在本地直接回傳 `{ok: true, results: new Map()}` 而不發起 HTTP 請求，而 `POST /api/state/get-batch` 端點則要求非空陣列。若清單中存在未通過用戶端校驗的命名空間，呼叫會立即以 `reason: 'VALIDATION_ARGS'` 回傳失敗。成功時回傳 `{ok: true, results}`，其中 `results` 是以命名空間為鍵的 `Map`，每筆條目本身是 `{ok: true, state}`，缺失的命名空間對應 `{ok: true, state: null}`。失敗時回傳 `{ok: false, results: <空 Map>, reason, hint}`。

### setGlobalState

```ts
setGlobalState(
  namespace: string,
  data: object,
): Promise<
  | { ok: true, state: object }
  | { ok: false, reason: string, hint: string }
>
```

透過 `POST /api/state/set` 以整份文件覆寫的方式寫入指定命名空間的全域狀態，並使該命名空間的讀取快取失效。`data` 必須是可 JSON 序列化的普通物件；`/api/state/set` 不接受 `null`，刪除條目請使用 `deleteGlobalState()`。非平凡負載建議優先使用 `updateGlobalState()`，`setGlobalState()` 每次均會傳輸整份文件。成功時回傳 `{ok: true, state}` 回顯寫入的 `data`；失敗時回傳 `{ok: false, reason, hint}`。

| 參數 | 說明 |
|------|------|
| `namespace` | 儲存命名空間 |
| `data` | 要儲存的普通物件 |

### patchGlobalState

```ts
patchGlobalState(
  namespace: string,
  operations: RFC6902Operation[],
): Promise<
  | { ok: true, applied: number, created: boolean }
  | { ok: false, reason: string, hint: string }
>
```

透過 `POST /api/state/patch` 原子性套用非空的 RFC 6902 JSON Patch 操作陣列，並使該命名空間的讀取快取失效。若狀態尚未存在，伺服端會以 `{}` 為基準初始化並回傳 `created: true`。成功時回傳 `{ok: true, applied, created}`；遇到 HTTP 409 的 `test` 操作失敗或父路徑缺失時回傳 `{ok: false, reason: 'CONFLICT', hint}`；校驗、HTTP 或傳輸失敗回傳 `{ok: false, reason, hint}`。絕大多數場景建議使用 `updateGlobalState()`，無需手動構造 patch 操作。

| 參數 | 說明 |
|------|------|
| `namespace` | 儲存命名空間 |
| `operations` | 非空的 RFC 6902 patch 操作陣列 |

### updateGlobalState

```ts
updateGlobalState(
  namespace: string,
  updater: (currentState: object, meta: { attempt: number, namespace: string })
    => object | null | undefined | Promise<object | null | undefined>,
  options?: { maxOperations?: number, maxRetries?: number, asyncDiff?: boolean },
): Promise<
  | { ok: true, state: object | null, updated: boolean, created?: boolean }
  | { ok: false, reason: string, hint: string }
>
```

**推薦的讀—改—寫介面。** 先使讀取快取失效並取得最新狀態，再將深拷貝傳入 `updater`，狀態不存在時傳入 `{}`。系統在內部透過 `buildObjectPatchOperationsAsync()` 生成最小 RFC 6902 差異，並在 `options.asyncDiff === false` 時改走同步計算，僅透過 `patchGlobalState()` 傳輸變更切片。`updater` 回傳 `null`、`undefined` 或未產生差異的物件時，不發起寫入並直接回傳 `{ok: true, state, updated: false}`。遇到 409 並行衝突時會自動重試，重試次數由 `options.maxRetries` 控制，預設為 `1`；`options.maxOperations` 預設為 `2000`。該函式永不拋出例外，reducer 拋錯或回傳非普通物件均會以 `reason: 'VALIDATION_ARGS'` 回報。

```js
await context.updateGlobalState('my-plugin', (current = {}) => ({
  ...current,
  counter: (current.counter || 0) + 1,
  lastUpdated: Date.now(),
}));
```

### deleteGlobalState

```ts
deleteGlobalState(
  namespace: string,
): Promise<{ ok: true } | { ok: false, reason: string, hint: string }>
```

透過 `POST /api/state/delete` 刪除指定命名空間的全域狀態，並使讀取快取失效。該操作具備冪等性，狀態不存在時同樣回傳成功。成功時回傳 `{ok: true}`；失敗時回傳 `{ok: false, reason, hint}`。

### listGlobalStateNamespaces

```ts
listGlobalStateNamespaces(): Promise<
  | { ok: true, namespaces: string[] }
  | { ok: false, namespaces: [], reason: string, hint: string }
>
```

透過 `POST /api/state/list` 列舉目前使用者已持久化的全部全域狀態命名空間。成功時回傳依字典序排序的 `namespaces` 陣列，失敗時回傳 `{ ok: false, namespaces: [], reason, hint }`。

### 最佳實踐

- 優先使用 `updateGlobalState()` 進行讀—改—寫，不要手動串接 `getGlobalState()` 與 `setGlobalState()` 或 `patchGlobalState()`。
- `setGlobalState()` 僅用於初次寫入或有意整份替換文件；移除命名空間請使用 `deleteGlobalState()`。
- 負載保持為可 JSON 序列化的普通物件，不支援頂層陣列或基本型別。
- 檢查 `result.ok` 並依 `result.reason` 分支處理，不要直接翻譯 `hint`。

### 錯誤原因

每次呼叫失敗均會回傳 `{ok: false, reason, hint}`。可能的 `reason` 值：

| Reason | 觸發時機 | 建議處理 |
|---|---|---|
| `VALIDATION_ARGS` | 未通過用戶端命名空間校驗、`operations` 為空、`updater` 非函式、reducer 拋錯或回傳值非普通物件 | 修正呼叫端引數或 reducer 實作 |
| `CONFLICT` | `patchGlobalState()` 回傳 HTTP 409，或 `updateGlobalState()` 用盡 `maxRetries` | 重新讀取當前狀態後再試 |
| `HTTP_ERROR` | 其他非 2xx HTTP 回應，包括伺服端命名空間或負載校驗回傳的 HTTP 400 | 檢查 `hint` 中的狀態碼並向使用者提示錯誤 |
| `TRANSPORT_ERROR` | `fetch` 拋出例外：網路錯誤、CORS 或請求中止 | 重試或向使用者提示網路錯誤 |

`hint` 欄位為英文、不超過 120 字元的可操作診斷資訊。面向使用者的在地化文案請依 `reason` 切換，不要直接翻譯 `hint`。

範例：

```js
const result = await context.updateGlobalState('my-ext', (cur) => ({ ...cur, x: 1 }));
if (!result.ok) {
    switch (result.reason) {
        case 'CONFLICT':
            toastr.warning(t('儲存時與其他寫入衝突，請重試。'));
            break;
        case 'HTTP_ERROR':
        case 'TRANSPORT_ERROR':
            toastr.error(t('無法連線伺服器，變更未儲存。'));
            break;
        case 'VALIDATION_ARGS':
            console.error('[my-ext] 參數錯誤：', result.hint);
            break;
        default:
            console.warn('[my-ext] 儲存失敗：', result.reason, result.hint);
    }
    return;
}
```

### HTTP 端點 `/api/state/*`

全域狀態依使用者儲存在 `globalStates` 儲存庫桶中，檔案系統後端位於 `states/` 目錄，SQLite / Postgres / MySQL 後端位於 `named_docs` 資料表。`/api/state` 路由如下：

| 方法 | 路徑 | 請求 | 回應 |
|------|------|------|------|
| `GET` | `/api/state/get` | 查詢參數：`namespace`、`account` | `{ ok: true, data: object \| null }`，附帶 `ETag` 與 `Cache-Control: private, no-cache, max-age=1`；快取命中回傳 `304`，錯誤回傳 `400` / `403` / `500` `{ code, resource, detail }` |
| `POST` | `/api/state/get` | 請求體：`{ namespace }` | `{ ok: true, data: object \| null }` |
| `POST` | `/api/state/get-batch` | 請求體：`{ namespaces: string[] }` | `{ ok: true, data: Record<string, object \| null> }`，要求非空陣列並在伺服端去重 |
| `POST` | `/api/state/set` | 請求體：`{ namespace, data }` | `{ ok: true }`，`data` 必須為普通物件 |
| `POST` | `/api/state/patch` | 請求體：`{ namespace, operations }` 或 `{ namespace, operation }` | `{ ok: true, applied: number, created: boolean }`，衝突回傳 `409` `{ error, code }`，非法操作回傳 `400` |
| `POST` | `/api/state/delete` | 請求體：`{ namespace }` | `{ ok: true, deleted: boolean }`，冪等 |
| `GET` / `POST` | `/api/state/list` | — | `{ ok: true, namespaces: string[] }`，依字典序升序 |

## 聊天生命週期

### getCurrentChatId

```ts
getCurrentChatId(): string | undefined
```

回傳當前聊天的檔名（不含 `.jsonl`）。群組回傳群組的 `chat_id`，單人聊天回傳 `characters[characterId].chat`。沒有選中角色或群組時回傳 `undefined`。

### reloadCurrentChat

```ts
reloadCurrentChat(): Promise<void>
```

從硬碟重新載入當前聊天。使用互斥鎖——併發呼叫會被串行化，所以從多個事件處理器中呼叫是安全的。

### renameChat

```ts
renameChat(oldFileName: string, newName: string): Promise<void>
```

重新命名聊天檔案。`newName` 應該不帶 `.jsonl` 副檔名。

### openCharacterChat

```ts
openCharacterChat(fileName: string): Promise<void>
```

切換到當前角色的另一個聊天。會先清空當前的聊天資料。

### closeCurrentChat

```ts
closeCurrentChat(): Promise<boolean>
```

關閉當前聊天，返回角色列表。返回 `true` 表示成功，`false` 表示生成正在進行且使用者拒絕中斷。

### doNewChat

```ts
doNewChat(options?: { deleteCurrentChat?: boolean }): Promise<void>
```

為當前角色建立一個全新的聊天。當 `deleteCurrentChat: true` 時會刪除之前活躍的聊天檔案 —— 謹慎使用，這是破壞性操作。

### getPastCharacterChats

```ts
getPastCharacterChats(characterId?: number): Promise<Array<{
    file_name: string,    // 含 ".jsonl" — 想拿 chat id 用 path.parse(name).name 取
    file_id: string,      // 不帶 ".jsonl" 的 basename;openCharacterChat 期望這種形式
    file_size: string,    // 格式化後的大小(如 "12.3 KB")
    mes: string,          // 第一條訊息預覽
    last_mes: number,     // 最後修改時間戳(ms)
}>>
```

列出某個角色已有的全部聊天。`characterId` 省略時預設為當前角色（`this_chid`）。`file_id` 欄位是應用層 chat 識別符 —— 把它傳回 `openCharacterChat` / `deleteCharacterChat` / `renameChat`（這些函式期望不帶 `.jsonl` 後綴的名字）。

### deleteCharacterChat

```ts
deleteCharacterChat(characterId: string, fileName: string): Promise<void>
```

永久刪除指定角色的某個歷史聊天。`fileName` 是 chat id（不帶後綴）；末尾若帶 `.jsonl` 會被自動剝除。

### openGroupChat

```ts
openGroupChat(groupId: string, chatId: string): Promise<void>
```

切換到某個群組內的特定聊天。

### context.chats

在 `lukerContext` 與 `getContext()` 上統一暴露單人與群組聊天生命週期操作：

```ts
context.chats: {
    rename(oldFileName: string, newName: string): Promise<void>,
    openCharacter(fileName: string): Promise<void>,
    openGroup(groupId: string, chatId: string, options?: { skipSwitchGuard?: boolean }): Promise<boolean>,
    close(): Promise<boolean>,
    createNew(options?: { deleteCurrentChat?: boolean }): Promise<void>,
    createNewGroup(groupId: string): Promise<void>,
    getPastCharacter(characterId?: number): Promise<ChatInfo[]>,
    getPastGroup(groupId: string): Promise<ChatInfo[]>,
    deleteCharacter(characterId: string, fileName: string, options?: object): Promise<void>,
    renameGroup(groupId: string, oldChatId: string, newChatId: string, updatedGroup?: object | null): Promise<void>,
    deleteGroup(groupId: string, chatId: string, options?: { jumpToNewChat?: boolean, mediaPrompt?: boolean, skipSwitchGuard?: boolean }): Promise<void>,
    deleteGroupByName(groupId: string, chatName: string, options?: { mediaPrompt?: boolean, skipSwitchGuard?: boolean }): Promise<void>,
    branch(mesId: number, options?: { swipeId?: number | null }): Promise<string | null>,
    convertSoloToGroup(): Promise<void>,
    merge(params: { isGroup: boolean, avatarUrl?: string, groupId?: string, segments: object[], targetName: string }): Promise<string>,
    split(params: { isGroup: boolean, avatarUrl?: string, groupId?: string, sourceFileName: string, splitPoints: number[], targetNames: string[] }): Promise<string[]>,
}
```

- `branch` 從指定訊息 `mesId` 建立分支聊天並切換開啟。
- `convertSoloToGroup` 將目前單人聊天轉換為群組聊天。
- `merge` 與 `split` 呼叫 `/api/chats/merge`、`/api/chats/group/merge`、`/api/chats/split` 與 `/api/chats/group/split` 原子介面並回傳新建立的聊天名稱。

### saveChat

```ts
saveChat(): Promise<void>
```

如果當前還沒在儲存，把當前聊天寫到硬碟。會等一個短時間視窗讓進行中的儲存完成，再觸發自身的儲存。多數外掛不需要呼叫這個——[訊息 API](#訊息-api) 會自動持久化。

### saveChatDebounced

```ts
saveChatDebounced(): void
```

安排一次聊天儲存，觸發後等 1 秒空檔才真正落盤；視窗內重複呼叫會合併成一次儲存。適合連續編輯的場景批次持久化，例如一條訊息陸續插入多張生成圖片時，每張圖均呼叫一次也只會落盤一次。同步回傳，實際儲存在背景經由 [`saveChat`](#savechat) 執行。

### printMessages

```ts
printMessages(options?: { clear?: boolean }): Promise<void>
```

從記憶體中的 `chat` 陣列重新渲染聊天 DOM。在訊息 API 之外執行了大量聊天突變後使用。

### clearChat

```ts
clearChat(options?: { clearData?: boolean }): Promise<void>
```

清空已渲染的訊息。`clearData: true` 還會清空記憶體中的 `chat` 陣列並重置 `extensionPrompts`。

### sendSystemMessage

```ts
sendSystemMessage(type: string, text?: string, extra?: object): void
```

把一條系統訊息插入聊天。`type` 必須是系統訊息類型之一（`HELP`、`WELCOME`、`EMPTY`、`GENERIC`、`NARRATOR`、`COMMENT`、`SLASH_COMMANDS`、`FORMATTING`、`HOTKEYS`、`MACROS`、`WELCOME_PROMPT`、`ASSISTANT_NOTE`、`ASSISTANT_MESSAGE`）。

```js
ctx.sendSystemMessage('GENERIC', 'Plugin loaded successfully.');
```

## 擴充提示詞（深度注入）

擴充提示詞讓外掛可以在 prompt 的指定位置與深度注入文字。它們在 prompt 組裝期間被求值，並應用於每次生成請求。

### setExtensionPrompt

```ts
setExtensionPrompt(
    key: string,
    value: string,
    position: number,
    depth: number,
    scan?: boolean,
    role?: number,
    filter?: () => boolean | Promise<boolean>,
): void
```

| 參數 | 說明 |
|------|------|
| `key` | 此提示詞 slot 的唯一識別碼。重用同一 key 會覆寫 |
| `value` | 要注入的文字。傳 `''` 移除 |
| `position` | `0` = 故事字串之後（BEFORE_PROMPT）、`1` = 在聊天中於 `depth`（IN_CHAT）、`2` = 聊天之後（IN_PROMPT） |
| `depth` | `position === 1` 時，距離聊天尾端的距離。`0` = 在最後一條訊息之後 |
| `scan` | 為 `true` 時，提示詞文字會貢獻給世界書掃描 |
| `role` | 說話者角色（`0` = system、`1` = user、`2` = assistant） |
| `filter` | 可選 gate；提供且解析為 falsy 時，跳過此提示詞 |

```js
const ctx = Luker.getContext();

ctx.setExtensionPrompt(
    'my-plugin-context',
    'You have access to a calculator tool.',
    1,                  // IN_CHAT
    0,                  // depth：插在最後一條訊息之後
    false,              // 不作為 WI 來源掃描
    0,                  // SYSTEM 角色
);

// 移除提示詞
ctx.setExtensionPrompt('my-plugin-context', '');
```

### extensionPrompts

```ts
context.extensionPrompts: Record<string, ExtensionPrompt>
```

當前已註冊擴充提示詞的唯讀視圖。每次呼叫 `clearChat` 時這個 map 會被重置為 `{}`。

## Swipe API

外掛可以用程式驅動 swipe 導航，並檢視 swipe 狀態。

```ts
context.swipe.left(event?, options?): Promise<void>
context.swipe.right(event?, options?): Promise<void>
context.swipe.to(event, direction, options?): Promise<void>
context.swipe.show(): void
context.swipe.hide(options?: { hideCounters?: boolean }): void
context.swipe.refresh(updateCounters?: boolean, fade?: boolean): void
context.swipe.isAllowed(): boolean
context.swipe.state(): SwipeState
```

| 方法 | 說明 |
|------|------|
| `left` / `right` | 在指定方向 swipe（event 引數可選，僅 UI 整合需要） |
| `to` | 通用 swipe；`direction` 為 `SWIPE_DIRECTION.LEFT` / `RIGHT`。支援 `forceMesId`、`forceSwipeId`、`forceDuration` 覆寫 |
| `show` / `hide` | 切換 swipe 按鈕顯示 |
| `refresh` | 重新計算每條訊息的 swipe 控制項 |
| `isAllowed` | 當前是否允許 swipe（聊天存在、未在生成、未在動畫中） |
| `state` | 當前的 `SWIPE_STATE`（`NONE` 加上動畫中狀態） |

```js
const ctx = Luker.getContext();

if (ctx.swipe.isAllowed()) {
    await ctx.swipe.right();
}
```

## 訊息媒體輔助函式

管理訊息上的圖片 / 檔案附件的輔助函式。它們作用於訊息物件的 `extra.media` 與 `extra.files` 陣列。

### appendMediaToMessage

```ts
appendMediaToMessage(messageObj: ChatMessage, messageElement: JQuery, scrollBehavior?: string): void
```

把 `messageObj.extra.media[]` 與 `messageObj.extra.files[]` 中的所有媒體渲染到指定的訊息元素中。會遵循 `media_display` 與 `inline_image` 旗標。在重新渲染加入了媒體的訊息時用得到。

### ensureMessageMediaIsArray

```ts
ensureMessageMediaIsArray(messageObj: ChatMessage): void
```

就地把舊版的單條 `extra.media` / `extra.image` 屬性遷移成陣列。若需要處理可能由舊程式寫過的訊息，先呼叫此函式再讀 `extra.media`。

### getMediaDisplay

```ts
getMediaDisplay(messageObj: ChatMessage): string
```

回傳訊息的 `MEDIA_DISPLAY` 模式（預設取全域設定）。

### getMediaIndex

```ts
getMediaIndex(messageObj: ChatMessage): number
```

回傳當前選中的媒體索引，會被夾到有效的 `0..media.length-1` 範圍內。索引超出範圍時回傳 `0`。

### scrollChatToBottom

```ts
scrollChatToBottom(options?: { waitForFrame?: boolean }): void
```

把聊天滾動到底部。當使用者已往上滾且 `auto_scroll_chat_to_bottom` 為關時是 no-op。`waitForFrame: true` 會先等 `requestAnimationFrame` 讓 layout 穩定。

### scrollOnMediaLoad

```ts
scrollOnMediaLoad(): Promise<void>
```

等所有聊天 `<img>` / `<video>` / `<audio>` 元素的 load 事件（帶 timeout）並在它們確定 layout 後重新錨定捲動位置。在加入媒體後呼叫，這樣聊天不會跳動。
