# 角色卡開發者指南

本指南面向角色卡創作者，介紹如何利用 Luker 的擴充能力建立更豐富、更智慧的角色卡。Luker 在保持與 SillyTavern 角色卡格式完全相容的基礎上，提供了多項增強功能。

## 角色卡擴充欄位

Luker 使用角色卡 `data.extensions` 中的多個命名空間儲存擴充資料。這些欄位不會影響角色卡在 SillyTavern 中的正常使用——不識別的欄位會被忽略。

### data.extensions 擴充欄位結構

```json
{
  "data": {
    "extensions": {
      "luker": {
        "chat_completion_preset": "string",
        "dedicated_personas": [],
        "embedded_skills_source": {}
      },
      "memory_graph": {
        "schemaOverride": {
          "nodeTypes": [
            { "name": "string", "label": "string", "color": "#hex" }
          ]
        },
        "advancedOverride": {}
      },
      "orchestrator": {
        "presetLibraries": {},
        "activePresetIds": {},
        "lockedMode": "string"
      },
      "card_app": {
        "enabled": true,
        "entry": "index.js"
      }
    }
  }
}
```

| 欄位路徑 | 類型 | 說明 |
|---------|------|------|
| `luker.chat_completion_preset` | string | 綁定到角色卡的推薦聊天補全預設 |
| `luker.dedicated_personas` | array | 綁定到角色卡的專屬使用者人設 |
| `luker.embedded_skills_source` | object | 隨角色卡分發的內建技能 |
| `memory_graph.schemaOverride` | object | 記憶圖的自訂節點類型 schema 覆寫 |
| `memory_graph.advancedOverride` | object | 記憶圖的角色級進階設定覆寫 |
| `orchestrator.presetLibraries` | object | 角色級編排方案庫 |
| `orchestrator.activePresetIds` | object | 各模式目前啟用的編排方案 ID |
| `orchestrator.lockedMode` | string | 可選的角色卡鎖定編排模式 |
| `card_app.enabled` | boolean | 是否啟用 CardApp |
| `card_app.entry` | string | CardApp 資料夾下的入口模組檔名，預設 `index.js`。入口檔案必須匯出 `init(ctx)` 函式。同目錄下的 `style.css` 會依約定自動載入。 |

> [!NOTE]
> 綁定預設、專屬人設、角色級編排方案與隨卡附帶的技能均寫入 `data.extensions`，隨 PNG/JSON 角色卡一同匯出分發。執行時期聊天狀態、角色狀態與伺服端儲存的 CardApp 原始碼版本歷史獨立儲存，不包含在角色卡檔案內。

## 綁定預設和人設

Luker 支援在角色卡中綁定推薦的生成預設和使用者人設。當使用者載入角色卡時，可以一鍵套用創作者推薦的設定，確保最佳的角色扮演體驗。

綁定資訊直接儲存在 `data.extensions.luker` 中：

- **推薦預設**：指定最適合該角色的生成預設（溫度、取樣參數等）
- **推薦人設**：指定與角色互動時建議使用的使用者人設

這些綁定在角色卡設定面板或透過**工作台 → AI 問問**進行設定。

## 設定編排工作流

[編排器](/zh-TW/advanced/orchestrator/)允許角色卡創作者定義複雜的提示詞編排工作流。透過編排器，你可以：

- 定義多步驟的提示詞處理管線
- 在生成前後插入自訂邏輯
- 根據對話狀態動態調整提示詞結構

編排工作流可以綁定到角色卡，當使用者載入角色卡時自動啟動。

## 自訂記憶圖 Schema

[記憶圖](/zh-TW/advanced/memory-graph)支援角色卡級別的節點類型 schema 自訂。透過在角色卡的擴充資料中定義 `data.extensions.memory_graph.schemaOverride`，你可以為角色定製專屬的記憶結構。

例如，一個奇幻世界的角色卡可以定義如下 schema：

```json
{
  "data": {
    "extensions": {
      "memory_graph": {
        "schemaOverride": {
          "nodeTypes": [
            { "name": "character", "label": "角色", "color": "#4A90D9" },
            { "name": "location", "label": "地點", "color": "#7ED321" },
            { "name": "quest", "label": "任務", "color": "#F5A623" },
            { "name": "magic", "label": "魔法", "color": "#BD10E0" },
            { "name": "faction", "label": "陣營", "color": "#D0021B" }
          ]
        }
      }
    }
  }
}
```

自訂 schema 會覆蓋預設的節點類型集合，讓記憶圖的提取和組織更貼合角色的世界觀。

## CardApp 開發

[CardApp](/zh-TW/advanced/cardapp/) 是 Luker 的角色卡內嵌應用系統，允許你在角色卡中嵌入互動式 JavaScript 應用。

### 適用場景

- **狀態追蹤**：好感度、體力值、庫存等遊戲化元素
- **互動元素**：骰子、卡牌、小遊戲
- **視覺化**：關係圖、時間線、地圖
- **自訂 UI**：角色專屬的介面元件

### 應用定義結構

CardApp 定義在角色卡的 `data.extensions.card_app` 欄位中。角色卡裡只存開關和入口檔名，實際程式碼以檔案形式存放在 CardApp 的角色級目錄（由 Studio 管理）：

```json
{
  "data": {
    "extensions": {
      "card_app": {
        "enabled": true,
        "entry": "index.js"
      }
    }
  }
}
```

執行時把 `index.js`（或 `entry` 指向的檔案）以 ES 模組方式從 `/api/card-app/<charId>/<entry>` 載入，同目錄下若有 `style.css` 也會自動注入。建議用 Studio 編輯/儲存/版本管理這些檔案。

### 入口函式

CardApp 的入口模組必須匯出 `init(ctx)` 函式，接收上下文物件：

```javascript
export async function init(ctx) {
  const container = ctx.container;

  // 讀取持久化狀態 — getChatState 是非同步的(server-backed 狀態)
  const state = await ctx.getChatState('my_app');
  render(state);

  // 渲染 UI
  function render(state) {
    const fav = state?.favorability ?? 0;
    container.innerHTML = `
      <div class="fav-panel">
        <h3>好感度</h3>
        <div class="fav-bar">
          <div class="fav-fill" style="width: ${Math.min(fav, 100)}%"></div>
        </div>
        <span>${fav} / 100</span>
      </div>
    `;
  }
}
```

### 上下文 API（ctx）

CardApp 的上下文物件提供以下 API：

#### 訊息與生成

| API | 說明 |
|-----|------|
| `ctx.container` | 應用的DOM容器元素 |
| `ctx.charId` | 當前角色ID |
| `ctx.sendMessage(text, options?)` | 經由 `chatInput.send` 傳送訊息並遵守傳送互斥鎖；`options.silent` 為真時執行靜默提示 |
| `ctx.isGenerating()` | 回傳目前是否正在生成回覆 |
| `ctx.stopGeneration()` | 停止當前生成 |
| `ctx.continueGeneration()` | 繼續生成 |
| `ctx.getHistory(limit?, offset?)` | 取得聊天歷史記錄，支援限制條數和偏移 |
| `ctx.editMessage(messageId, newText)` | 編輯指定訊息 |
| `ctx.deleteMessage(messageId)` | 刪除指定訊息 |
| `ctx.deleteLastMessage()` | 刪除最後一條訊息 |
| `ctx.swipe()` | 切換到下一個回覆變體 |
| `ctx.regenerate()` | 重新生成最後一條AI訊息（呼叫`Generate('regenerate')`） |

#### 資料與狀態

| API | 說明 |
|-----|------|
| `ctx.getCharacterData()` | 取得當前角色資料（唯讀） |
| `ctx.updateCharacterFields(fields)` | 更新角色欄位並儲存。支援name、description、personality、scenario、first_mes、mes_example、system_prompt、post_history_instructions、creator_notes、creator、character_version、tags（逗號分隔字串）、talkativeness（數字）、depth_prompt相關欄位 |
| `ctx.getChatState(namespace, options?)` | **非同步** 讀取聊天綁定的狀態（server-backed，`/api/chats/state/`）。HP / 金幣 / 好感度 / 物品 / 任務旗標這類用聊天變數。 |
| `ctx.updateChatState(namespace, updater, options?)` | **非同步** reducer 風格寫入聊天狀態，回傳 `{ ok, state, updated }`。 |
| `ctx.patchChatState(namespace, operations, options?)` | **非同步** 對聊天狀態套用 JSON-patch 操作。 |
| `ctx.deleteChatState(namespace, options?)` | **非同步** 刪除一個聊天狀態命名空間。 |
| `ctx.listChatStateNamespaces(options?)` | **非同步** 列舉目前聊天已持久化的所有聊天狀態命名空間，回傳 `{ ok, namespaces }`。 |
| `ctx.getCharacterState(namespace)` | **非同步** 讀取角色綁定的狀態（avatar 自動繫結），跨該角色的所有聊天保留。 |
| `ctx.setCharacterState(namespace, data)` | **非同步** 寫入角色綁定的狀態（avatar 自動繫結），傳 `null` 表示刪除。 |
| `ctx.listCharacterStateNamespaces()` | **非同步** 列舉目前角色已持久化的所有角色狀態命名空間，回傳 `{ ok, namespaces }`。 |
| `ctx.getVariable(key)` | 讀取聊天變數（來自 `chat_metadata.variables`，即 <code v-pre>{{getvar::key}}</code> 讀的同一個桶）。 |
| `ctx.setVariable(key, value, options?)` | **非同步** 設定聊天變數。預設寫入 `chat_metadata.variables`（會話級，貫穿整個 chat）。傳 `{ floor: <訊息索引> }` 則改走變數 op-log，把這次寫入繫結到該樓的**當前 swipe**——切 swipe / 切回 / 刪樓 / 建立分支均會經過 rebuilder 重放，效果跟 AI 在訊息裡直接寫 <code v-pre>{{setvar}}</code> 一致。繫結樓層的路徑會把 value 強制轉成字串（op-log 的儲存格式只承載字串）。如果需要「結構化的逐樓狀態 + 獨立命名空間 + 自己的 commit log」，改用 `ctx.lukerContext.createFloorState({ namespace })`。 |

#### 聊天管理

| API | 說明 |
|-----|------|
| `ctx.getChatList()` | 取得當前角色的聊天列表 |
| `ctx.switchChat(chatName)` | 切換到指定聊天 |
| `ctx.newChat()` | 建立新聊天 |
| `ctx.closeChat()` | 關閉當前聊天 |

#### 世界書操作

| API | 說明 |
|-----|------|
| `ctx.getWorldBooks()` | 取得當前角色可見的世界書名稱列表（角色主世界書 + 角色附加世界書 + 聊天綁定 + 全域啟用，已去重）。傳 `{ withSource: true }` 可拿到帶 `source: 'character' \| 'character_aux' \| 'chat' \| 'global'` 的標註列表 |
| `ctx.getCharacterAuxWorldBooks()` | 取得當前角色綁定的附加世界書（非主世界書）。這些與主世界書一同參與提示詞組裝，但透過 Luker 的世界書編輯器單獨管理 |
| `ctx.getWorldBookEntries(bookName)` | 取得指定世界書的所有條目 |
| `ctx.createWorldBookEntry(bookName, fields?)` | 建立世界書條目，回傳新條目物件（含 uid） |
| `ctx.updateWorldBookEntry(bookName, uid, patch)` | 更新世界書條目（淺合併） |
| `ctx.deleteWorldBookEntry(bookName, uid)` | 刪除世界書條目 |

#### 內建預設

| API | 說明 |
|-----|------|
| `ctx.builtinPresets` | [`getContext().presets.builtins`](/zh-TW/development/extension-api/presets-and-prompts#presets-builtins) 的唯讀鏡像，暴露 `IDS`、`REFS`、`CURRENT_PRESET_SENTINEL`、`list()`、`getMeta(refOrId)`、`isBuiltinRef(value)`、`isCurrentPresetSentinel(value)`、`resolvePluginPreset(rawValue, opts?)`、`load(refOrId, opts?)`、`getSync(refOrId)` 與 `ensureLoaded(refOrId, opts?)`（不包含 `copyToLibrary`）。 |
| `ctx.listPresetGroups(collection?)` | [`getContext().presets.getGroups`](/zh-TW/development/extension-api/presets-and-prompts#presets-getgroups) 的唯讀鏡像，回傳指定集合的 `{ id, name, parentId, presets }` 分組複製清單。 |

#### 事件與生命週期

| API | 說明 |
|-----|------|
| `ctx.eventSource` | Luker 的內部事件匯流排。訂閱用 `ctx.eventSource.on(eventName, handler)`，取消訂閱用 `ctx.eventSource.off(eventName, handler)`。事件名在 `ctx.lukerContext.eventTypes` 上（`CHAT_CHANGED`、`MESSAGE_DELETED`、`MESSAGE_SWIPED` 等）。每次 `.on()` 均搭配 `ctx.onDispose(() => ctx.eventSource.off(eventName, handler))`，CardApp 卸載時監聽器才會被移除乾淨。 |
| `ctx.addEventListener(target, event, handler, options?)` | 訂閱 DOM 元素上的事件。`target` 通常是 `ctx.container` 或 `querySelector` 的回傳值；用於容器內的 UI 事件如 click、keydown、scroll。CardApp 卸載時監聽器會自動移除。 |
| `ctx.setInterval(fn, ms)` | `setInterval` 的封裝，卸載時控制代碼自動清理。 |
| `ctx.setTimeout(fn, ms)` | `setTimeout` 的封裝，卸載時控制代碼自動清理。 |
| `ctx.onDispose(fn)` | 註冊清理回呼，CardApp 卸載（切換聊天、熱重載、切換角色）時執行。 |
| `ctx.activityGuard` | 繫結生命週期的[後台活動保護](/zh-TW/development/extension-api/plugin-integration#後台活動保護)介面，提供 `acquire`、`run`、`hasUnloadGuard`、`hasChatSwitchGuard`、`hasKeepAliveHold`、`list` 與 `subscribe` 方法。`acquire` 與 `run` 預設將 `scope` 設為 `'chat'`，跨聊天任務需顯式傳入 `scope: 'global'`；活躍租約與 `subscribe` 監聽器均在 CardApp 卸載時自動釋放。 |
| `ctx.regex` | 凍結物件，暴露 `isScopedAllowed`、`setScopedAllowed`、`isPresetAllowed`、`setPresetAllowed`、`isScriptPaused` 與 `testScript`；角色作用域讀寫鎖定至目前繫結角色卡，卸載後呼叫寫入介面會拋出例外，方法詳情見 [`getContext().regex`](/zh-TW/development/extension-api/plugin-integration#正則執行時-api)。 |
| `ctx.aiBridge` | [`getContext().aiBridge`](/zh-TW/development/extension-api/plugin-integration#ai-頁面橋接-context-aibridge) 鏡像（`getTabId`、`isConnected`、`flushPendingWrites`、`connect`）。 |

範例 —— 為非同步 CardApp 任務啟用離開提醒、行動端後台保活與切換聊天確認：

```javascript
const controller = new AbortController();

await ctx.activityGuard.run({
    source: 'my-cardapp:turn-sim',
    label: '推演回合狀態',
    onCancel: () => controller.abort(),
}, async () => {
    await ctx.lukerContext.generateTask({
        taskMessages: [{ role: 'user', content: '計算下一回合狀態。' }],
        abortSignal: controller.signal,
    });
});
```

範例 —— 聊天切換或當前 swipe 改變時重新整理面板：

```javascript
export async function init(ctx) {
    const { eventTypes } = ctx.lukerContext;
    const refresh = () => render(ctx);

    ctx.eventSource.on(eventTypes.CHAT_CHANGED, refresh);
    ctx.eventSource.on(eventTypes.MESSAGE_SWIPED, refresh);
    ctx.onDispose(() => {
        ctx.eventSource.off(eventTypes.CHAT_CHANGED, refresh);
        ctx.eventSource.off(eventTypes.MESSAGE_SWIPED, refresh);
    });

    refresh();
}
```

### 安全限制

CardApp 運行在受限環境中：

- ✅ 可以操作 `ctx.container` 內的 DOM
- ✅ 可以透過 `ctx` API 讀寫聊天狀態
- ✅ 可以傳送訊息和控制生成
- ❌ 不應直接操作沙箱外的 DOM
- ❌ 不應直接發起網路請求
- ❌ 不應直接存取其他擴充功能的資料

### CardApp Studio

[CardApp Studio](/zh-TW/advanced/cardapp/studio) 是開發 CardApp 的完整環境，提供基於 CodeMirror 6 的程式碼編輯器、即時預覽、AI 輔助和 Git 版本歷史。建議透過 Studio 開發 CardApp，而非手動編輯 JSON。

### CardApp 創作約定

角色卡的 `system_prompt`（介面標籤「主提示詞」）與 `post_history_instructions` 保持留空，避免覆蓋使用者聊天補全預設的系統提示詞。所有面向模型的人設、世界規則、狀態格式與腳本約定統一放入透過 `data.extensions.world` 綁定的世界書中；CardApp Studio 與工作台「AI 問問」預設遵循此約定。

## 世界書最佳實踐

世界書（World Info / Lorebook）是角色卡的重要組成部分。以下是在 Luker 中使用世界書的最佳實踐：

### 1. 合理組織條目

- 按主題分組：角色背景、世界設定、重要事件等
- 使用清晰的關鍵詞觸發條件
- 避免條目之間的內容重疊

### 2. 利用預設綁定世界書

Luker 支援將世界書綁定到預設。當使用者切換預設時，關聯的世界書會自動啟動。這適用於需要不同世界觀設定的場景。

### 3. 搜尋工具與世界書整合

[搜尋工具](/zh-TW/extensions/search-tools)的搜尋 agent 可以將搜尋結果自動寫入世界書條目，實現即時資訊注入。創作者可以利用這一機制為角色提供即時知識更新能力。

### 4. 控制注入深度和順序

合理設定世界書條目的注入深度（depth）和排序（order），確保關鍵設定在提示詞中的位置合理。Luker 的搜尋工具提供了 `lorebookDepth`、`lorebookRole`、`lorebookEntryOrder` 等設定項來精細控制。

### 5. 與記憶圖配合

世界書提供靜態的世界設定，記憶圖提供動態的對話記憶。兩者互補：

- 世界書：不變的背景設定、角色關係、世界規則
- 記憶圖：對話中產生的事件、情感變化、新發現

## 角色卡分發注意事項

### 相容性

- `data.extensions.luker`、`data.extensions.memory_graph`、`data.extensions.orchestrator` 和 `data.extensions.card_app` 中的欄位在 SillyTavern 中會被忽略，不影響角色卡的正常使用
- 綁定預設、專屬人設、角色級編排方案與隨卡附帶的技能儲存在 `data.extensions` 中，會隨 PNG/JSON 角色卡一同匯出分發
- 執行時期聊天狀態、角色狀態與伺服端儲存的 CardApp 原始碼版本歷史獨立儲存，不包含在匯出的角色卡檔案內

### 建議

- 在角色卡描述中註明推薦使用 Luker 以獲得完整體驗
- 如果角色卡依賴 CardApp，說明所需的 Luker 版本
- 提供不依賴 Luker 擴充功能的基礎體驗，將 Luker 特性作為增強

## 相關頁面

- [CardApp Studio](/zh-TW/advanced/cardapp/studio) —— CardApp 的完整開發環境
- [AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 統一 AI 問問，支援角色卡與世界書編輯
- [記憶圖](/zh-TW/advanced/memory-graph) —— 長期記憶系統
- [編排器](/zh-TW/advanced/orchestrator/) —— 提示詞編排工作流
- [CardApp](/zh-TW/advanced/cardapp/) —— 角色卡內嵌應用詳細說明
- [擴充 API 參考](/zh-TW/development/extension-api/) —— API 詳細文件
