# 生成請求

發送 LLM 請求、向全域工具註冊表註冊工具、解析連線設定的相關 API。

## 發送 LLM 請求

推薦使用 `context.generateTask` —— 一次呼叫同時處理 profile 解析、世界書啟用、prompt 組裝、分派與回應正規化。Luker 內建的 search-tools、completion-preset-assistant、character-editor-assistant、記憶圖、orchestrator 均透過它發起 LLM 請求。第三方外掛也應該用這個 API，而不是自己拼裝 `sendOpenAIRequest` + `buildPresetAwarePromptMessages` + `connectionProfiles.resolve`。

::: info 為什麼要統一成一個 API
手動拼裝意味著每個外掛均得自行實現 profile 解析、世界書啟用、家族分派（openai vs kobold/novel/textgen）、回應解析。`generateTask` 把這些均收斂到一處，無論底層 API 家族是哪一種，均回傳正規化的結果結構。
:::

### 快速開始

最簡單的純文字請求 —— 自動遵循當前 prompt preset、角色卡與聊天世界書：

```js
const context = Luker.getContext();

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '你是一個翻譯助手。' },
        { role: 'user', content: '把這句話翻譯成法文:hello world。' },
    ],
    worldInfoSource: 'chat',  // 基於當前聊天歷史啟用世界書
    abortSignal: controller.signal,
});

console.log(result.assistantText);
```

### 選項參考

```ts
context.generateTask({
    taskMessages: Array<{role, content, ...}>,   // 必填:system / user / assistant / tool 訊息
    includeCharacterCard?: boolean = true,        // 是否在提示詞結構中帶上角色卡
    worldInfoSource?: 'none' | 'task' | 'chat' | 'custom' = 'none',
    customWorldInfoMessages?: Array | null = null, // worldInfoSource 為 'custom' 時必填
    runtimeWorldInfo?: object | null = null,      // 已預先解析的快照,會跳過啟用流程
    forceWorldInfoResimulate?: boolean = false,
    worldInfoType?: string = 'quiet',
    postActivationHook?: (snapshot: object) => object | null, // 注入前修改啟用後的世界書快照
    apiPresetName?: string = '',                  // 連線設定名稱(例如 'claude')
    llmPresetName?: string = '',                  // chat completion preset 名稱(例如 'low-temp')
    tools?: Array | null = null,                  // OpenAI 風格的工具定義
    toolChoice?: 'auto' | 'required' | 'none' | object = 'auto',
    jsonSchema?: object | null = null,            // 結構化輸出模式(與 tools 互斥)
    functionCallMode?: 'auto' | 'native' | 'prompt_xml' = 'auto',
    functionCallOptions?: object | null = null,   // 例如 { protocolStyle, requiredFunctionName }
    abortSignal?: AbortSignal | null = null,
    substituteMacros?: boolean = true,            // 解析 taskMessages.content 中的 {{...}}；編輯器類流程需關閉
    activity?: boolean | object = true,           // 預設附帶全域隱式活動租約；傳入 false 退出或傳入物件覆寫設定
}): Promise<{
    assistantText: string,
    toolCalls: Array<{ name, args, raw }>,
    jsonData: any,                  // jsonSchema 模式成功時填入
    reasoning: string | null,
    finishReason: string | null,
    usage: object | null,
    raw: any,                       // 發送方原始回應(供進階排錯使用)
}>
```

`assistantText` 在 `generateTask` resolve 之前會經過正則處理：帶 `pluginLanes: ['reply']` 的規則會在正規化之後就地改寫回傳的文字。詳見[正則規則作用範圍](/zh-TW/features/regex-scope)。

### `worldInfoSource` 模式

| 取值 | 含義 |
|------|------|
| `'none'`（預設） | 跳過世界書啟用。適合已經預先解析好 `runtimeWorldInfo` 或本任務根本不需要世界書的場景。 |
| `'task'` | 基於 `taskMessages` 啟用。任務本身驅動 WI 比對時使用。 |
| `'chat'` | 基於當前聊天歷史啟用（內部使用 `fallbackToCurrentChat: true`）。 |
| `'custom'` | 基於你顯式提供的 `customWorldInfoMessages` 啟用。 |

如果已經有解析好的 WI 快照（例如重試迴圈中快取了一份），直接傳 `runtimeWorldInfo` 並把 `worldInfoSource` 設成 `'none'`，可以跳過重複啟用。

`postActivationHook` 在世界書啟用後、提示詞組裝前執行。它接收歸一化後的快照（`worldInfoBeforeEntries`、`worldInfoAfterEntries`、`worldInfoDepth` 等欄位），回傳要注入的版本。`runtimeWorldInfo` 短路解析時不會執行該鉤子。

### 巨集替換

`substituteMacros` 預設為 `true`，`generateTask` 會在組裝前對每條 task 訊息的字串 `content` 跑一遍 `substituteParams`。這樣外掛請求裡也能解析跟主聊天路徑一致的 <span v-pre>`{{...}}`</span> 巨集 —— 包括 Luker 內建巨集（<span v-pre>`{{user}}`</span>、<span v-pre>`{{char}}`</span>、<span v-pre>`{{persona}}`</span>、<span v-pre>`{{datetime}}`</span>、<span v-pre>`{{random:a,b}}`</span> 等）和經由同一引擎註冊的擴充巨集（例如 MagVarUpdate 的 <span v-pre>`{{getvar::}}`</span> 系列）。

帶副作用的巨集（<span v-pre>`{{setvar::}}`</span>、<span v-pre>`{{addvar::}}`</span>、<span v-pre>`{{incvar::}}`</span>、<span v-pre>`{{decvar::}}`</span>、<span v-pre>`{{deletevar::}}`</span>）會經由 `skipSideEffects: true` 直接剝除，否則外掛每次請求均會重新觸發這些寫入，並污染 `chat_metadata.variables`。

#### 何時應該關閉

對於**編輯/創作類**流程，把 `substituteMacros` 設為 `false`：這些情境下 AI 的工作是閱讀或編輯含 <span v-pre>`{{...}}`</span> 字面量的源文字，如果 <span v-pre>`{{user}}`</span> 在 AI 看到之前就被展開，模型就無法對源範本做比對、diff 或修改了。

程式碼庫裡現有的具體例子：

- 角色卡編輯器 —— AI 在改包含 <span v-pre>`{{user}}`</span> / <span v-pre>`{{char}}`</span> 佔位符的卡欄位。
- 世界書 diff 分析 —— diff payload 裡的世界書條目所含的 <span v-pre>`{{...}}`</span> 本身就是分析對象。
- 預設編輯器 —— AI 在改給最終使用者使用的提示詞預設正文，正文裡攜帶 <span v-pre>`{{...}}`</span> 巨集。
- CardApp Studio AI —— 對話裡可能引用源文字片段供助手修改。

判斷原則：

- AI 在**生產**最終展示給使用者的內容 → 保持 `substituteMacros: true`。
- AI 在**閱讀或編輯**含 <span v-pre>`{{...}}`</span> 佔位符的源文字 → 顯式 `substituteMacros: false`。

### 工具呼叫

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '只能透過工具呼叫回傳結果。' },
        { role: 'user', content: '搜尋一下:claude opus 4 release notes。' },
    ],
    worldInfoSource: 'none',
    tools: [{
        type: 'function',
        function: {
            name: 'search_web',
            description: '搜尋網頁取得資訊。',
            parameters: {
                type: 'object',
                properties: { query: { type: 'string' } },
                required: ['query'],
            },
        },
    }],
    toolChoice: 'auto',
    functionCallMode: 'auto',
});

for (const call of result.toolCalls) {
    console.log(call.name, call.args);  // args 已經解析成物件
}
```

`result.toolCalls` 一律是 `{ name, args, raw }` 陣列。`args` 已經被解析成物件，不用再 `JSON.parse`。`raw` 是發送方回傳的原始 tool-call 物件，需要原始 `id` 時可用。

#### 強制單一函式

如果想讓模型必須呼叫某個特定函式：

```js
toolChoice: { type: 'function', function: { name: 'my_fn' } },
functionCallOptions: { requiredFunctionName: 'my_fn' },
```

#### 函式呼叫模式

| 模式 | 何時選用 |
|------|----------|
| `'auto'` | 預設值。遵循解析後連線設定的純文字函式呼叫設定：提供 `apiPresetName` 時依對應設定，否則遵循目前連線；啟用時使用 `'prompt_xml'`，否則使用 `'native'`。 |
| `'native'` | 強制使用原生工具呼叫（例如 OpenAI tools / Anthropic tool_use）。 |
| `'prompt_xml'` | 強制使用純文字 XML 工具呼叫，將工具定義嵌入 system prompt —— 適合不支援原生工具呼叫的模型。 |

### 結構化輸出 （JSON Schema）

非工具的結構化輸出：

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '把使用者資訊以 JSON 形式回傳。' },
        { role: 'user', content: 'Alice,32 歲,軟體工程師。' },
    ],
    worldInfoSource: 'none',
    jsonSchema: {
        type: 'object',
        properties: {
            name: { type: 'string' },
            age: { type: 'integer' },
            occupation: { type: 'string' },
        },
        required: ['name', 'age', 'occupation'],
        additionalProperties: false,
    },
});

console.log(result.jsonData);  // { name: 'Alice', age: 32, occupation: 'software engineer' }
```

`tools` 與 `jsonSchema` 互斥，只能傳其中一個。

### 錯誤處理

所有失敗均會擲出 `GenerateTaskError`，在 `context.GenerateTaskError` 暴露：

```js
try {
    await context.generateTask({ ... });
} catch (error) {
    if (error instanceof context.GenerateTaskError) {
        console.warn('generateTask failed:', error.code, error.message);
        if (error.code === 'rate_limit') {
            // 退避後重試
        }
    }
    throw error;
}
```

| `code` | 含義 |
|--------|------|
| `aborted` | 透過 `abortSignal` 主動中止。 |
| `network` | 網路層失敗（DNS、ECONNREFUSED 等）。 |
| `auth_missing` | 認證錯誤（401、缺 API key）。 |
| `rate_limit` | 觸發限流（429）。 |
| `invalid_input` | 選項不合法（例如同時傳了 `tools` 和 `jsonSchema`，或 `worldInfoSource:'custom'` 但未傳 `customWorldInfoMessages`）。 |
| `unsupported_api` | 解析出的請求 API 在執行時不支援。 |
| `capability_conflict` | 不可重試的服務商或模型能力衝突，例如解析後的模型不支援目前參數或功能組合，或發送方回傳了 `nonRetryable` 錯誤；同時設定 `error.nonRetryable = true`，並在存在時保留 `error.status`。 |
| `stream_unavailable` | 解析後的請求 API 不支援透過 `generateTaskStream` 進行串流（kobold / koboldhorde / novel / textgenerationwebui）。 |
| `tool_call_parse` | 模型回傳的 tool call `arguments` 無法 `JSON.parse`。 |
| `json_schema_violation` | `jsonSchema` 模式驗證失敗。 |
| `no_response` | 發送方沒回傳可用內容。 |
| `unknown` | 未分類失敗的兜底。 |

`error.cause` 在可用時攜帶原始底層錯誤；`error.details` 攜帶診斷上下文（例如 `tool_call_parse` 時被拒的 `rawArgs`）。

### 端到端範例

一個搜尋代理 —— 遵循使用者選擇的連線設定、迴圈工具呼叫直到模型給出最終結果、支援取消：

```js
const context = Luker.getContext();
const settings = extension_settings.my_search_agent;

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '你是搜尋代理,只能用 search_web。' },
        { role: 'user', content: userQuery },
    ],
    worldInfoSource: 'chat',          // 基於當前聊天啟用 WI
    apiPresetName: settings.connectionProfileName,  // 使用者選擇的,例如 'claude'
    llmPresetName: settings.presetName,             // 使用者選擇的,例如 'low-temp'
    tools: [searchWebTool],
    toolChoice: 'auto',
    functionCallMode: 'auto',
    abortSignal: controller.signal,
});

if (result.toolCalls.length === 0) {
    return { text: result.assistantText, calls: [] };
}
return {
    text: result.assistantText,
    calls: result.toolCalls.map(c => ({ name: c.name, args: c.args })),
};
```

### 傳輸方式

`generateTask` 依解析後預設的 `stream_openai` 欄位決定底層走 SSE 或一次性 POST：

- 命名的 `llmPresetName`（留空時回退到目前選中的 chat completion 預設）`stream_openai: true` → SSE 傳輸。慢速上游用得到，避免 HTTP 連線逾時；伺服端逐幀累積後拼成完整終態，呼叫方仍然只看到 `Promise<terminal>`。
- `stream_openai: false` → 一次性 POST。整個回應在一個 body 裡回傳。

無論走哪種方式，回傳形態完全一致。**呼叫方不需要設傳輸開關**，使用者在預設裡的選擇就是真相來源。非 OpenAI 族（kobold / koboldhorde / novel / textgenerationwebui）始終走一次性 POST。

如果你需要**即時渲染 token**，那是另一回事——和傳輸無關，要走下一節的 `generateTaskStream`。

### 串流回應

`generateTask` 不管走哪種傳輸均回傳終態結果。如果互動式場景需要在模型生成過程中即時渲染 token，請使用 `context.generateTaskStream`——它會回傳一對 split-stream：一個用於消費 delta 增量的 `AsyncIterable`，以及一個 `Promise` 取得與 `generateTask` 相同形態的終態結果。它始終走 OpenAI 族的串流 sender，不讀取預設的 `stream_openai` 欄位，因為「消費 chunk」本身就是呼叫方明確表達的訴求。

```js
const { stream, result } = context.generateTaskStream({
    taskMessages: [
        { role: 'system', content: 'You are a translator.' },
        { role: 'user', content: 'Translate this text into French: hello world.' },
    ],
    apiPresetName: settings.connectionProfileName,
    abortSignal: controller.signal,
});

// 選用:消費增量 chunk
for await (const chunk of stream) {
    if (chunk.type === 'text')      ui.appendAnswer(chunk.delta);
    if (chunk.type === 'reasoning') ui.appendThinking(chunk.delta);
}

// 終態 result —— 形態與 generateTask 完全一致
const final = await result;
console.log(final.assistantText, final.toolCalls);
```

#### Chunk 類型

```ts
type StreamChunk =
    | { type: 'text';      delta: string }
    | { type: 'reasoning'; delta: string };
```

- `text` —— assistant 文本增量。按到達順序串接所有 `text.delta` 等於 `final.assistantText`。
- `reasoning` —— 推理/思考增量（Claude thinking 區塊、OpenAI o 系列 reasoning、Gemini thought summaries）。串接所有 `reasoning.delta` 等於 `final.reasoning`。

`type` 是一個開放的判別欄位。請用 `switch (chunk.type)` 搭配 `default` 分支靜默忽略未知類型，這樣未來擴充（如 `citation_added`）不會破壞既有消費方。

#### 相容性矩陣

| 模式 | 串流行為 |
|------|----------|
| 純文本 | 完全支援。text 與 reasoning delta 透過 `stream` 抵達，終態 `result` 同樣持有正規化後的完整內容。 |
| `tools` | 支援。模型直接輸出工具呼叫時 `stream` 通常不會 yield 任何 chunk；終態 `result.toolCalls` 攜帶解析後的結構。 |
| `jsonSchema` | 支援。`stream` 以 text delta 形式輸出 JSON 文本（partial JSON，中途不可 parse）；終態 `result.jsonData` 拿到解析後的物件。適用於只需要最終結構化結果，但又想用串流傳輸保持長連線活躍以避免逾時的場景。 |
| `requestApi !== 'openai'` | 拋出 `GenerateTaskError({ code: 'stream_unavailable' })`。 |

#### 取消與錯誤傳播

`abortSignal` 用於取消請求。signal 觸發時，**同一個 `GenerateTaskError({ code: 'aborted' })` 實例**會同時拒絕 `stream`（終止進行中的 `for await`）和 `result`。網路、認證及其他執行時錯誤同樣遵循「同實例」約定 —— 在任一側 catch 即可。

從 `for await (const chunk of stream)` 中 `break` **不會**取消底層 HTTP 請求，只是停止本地消費。如需中止上游模型呼叫，請觸發 `abortSignal`。

#### 不消費 stream 的情形

直接 `await result` 也是合法的。在任何消費方掛接之前到達的增量會被丟棄（不為延遲消費快取），但內部累加器仍會構造出完整的終態 `result`。當你只想取得回應形態、不需要逐 token 渲染時使用此模式。

### resolveTaskAi

依 Luker 統一回退鏈路解析擴充套件 LLM 任務實際使用的連線設定檔（`apiPresetName`）與提示詞預設（`llmPresetName`），擴充套件無需直接讀取 `extensionSettings.connectionManager`。

```ts
context.resolveTaskAi(options?: {
    role?: 'auxiliary' | 'main';     // 預設：'auxiliary'
    ownConnection?: string;
    ownPreset?: string;
    pluginConnection?: string;
    pluginPreset?: string;
    fallbackConnection?: string;
    fallbackPreset?: string;
    defaultBuiltin?: string;
}): {
    apiPresetName: string;
    llmPresetName: string;
    connectionSource: 'own' | 'plugin' | 'fallback' | 'global' | 'main';
    presetSource: 'own' | 'plugin' | 'fallback' | 'global' | 'builtin' | 'main';
}
```

- **`role: 'auxiliary'`（預設）** —— 適用於背景輔助任務（記憶圖擷取、網路搜尋、AI 迭代等）：
  - 連線依「單任務覆寫 `ownConnection` → 擴充套件預設 `pluginConnection` → 回退項 `fallbackConnection` → 全域背景輔助模型（`connectionManager.auxiliaryProfile`）→ 目前主對話連線（`''`，`connectionSource: 'main'`）」依序解析。
  - 預設依「單任務覆寫 `ownPreset` → 擴充套件預設 `pluginPreset` → 回退項 `fallbackPreset` → 全域背景預設覆寫（`connectionManager.auxiliaryPreset`）→ 官方內建乾淨預設（`defaultBuiltin` 或 `plugin-only`）」依序解析，避免背景任務留空時誤用主對話 RP 預設。
- **`role: 'main'`** —— 適用於主筆或導演任務：
  - 連線依「`ownConnection` → `pluginConnection` → 目前主對話連線」解析，不繼承全域背景輔助模型。
  - 預設依「`ownPreset` → `pluginPreset` → `defaultBuiltin`（若指定）或目前主對話預設（`''`）」解析。

```js
const ctx = Luker.getContext();
const { apiPresetName, llmPresetName } = ctx.resolveTaskAi({
    role: 'auxiliary',
    ownConnection: settings.recallApiPresetName,
    ownPreset: settings.recallPresetName,
    pluginConnection: settings.defaultApiPresetName,
    pluginPreset: settings.defaultPresetName,
});
const result = await ctx.generateTask({ apiPresetName, llmPresetName, taskMessages });
```

### 後台活動保護

`generateTask` 與 `generateTaskStream` 均接受 `activity` 選項，預設為 `true`：

- **`true`** —— 預設值。自動申請一條全域隱式活動租約，欄位為 `source: 'core:generate-task'`、`scope: 'global'`、`ambient: true`、`guardUnload: true`、`keepAlive: true`，在請求執行期間維持瀏覽器離開頁面提醒與行動端後台保活，但不觸發應用內切換聊天確認。
- **`false`** —— 本次呼叫不自動申請活動租約。
- **純物件** —— 覆寫預設租約選項中的任意欄位：`source`、`label`、`scope`、`guardUnload`、`guardChatSwitch`、`keepAlive`、`ambient`、`onCancel`。若傳入 `scope: 'chat'`，同時會納入應用內切換聊天確認保護。

對於 `generateTaskStream`，租約從呼叫開始持續持有，直至終態 `result` 解決或拒絕為止。詳見[外掛整合 → 後台活動保護](/zh-TW/development/extension-api/plugin-integration#後台活動保護)。

## 訊息接管

對於希望由插件直接產出助理訊息、而非引導主 LLM 的場景，參見 **[訊息接管 API](./message-takeover.md)**。該 API 允許插件接管訊息本體的完整產出過程，跳過主 LLM 呼叫。

## 遷移手冊

如果你的外掛以前直接呼叫 `sendOpenAIRequest`，這裡是平移指引。

### 對照表

| 舊 | 新 |
|----|----|
| `import { sendOpenAIRequest } from '../../openai.js'` | 用 `context.generateTask`（無需 import） |
| `import { resolveChatCompletionRequestProfile } from '../connection-manager/profile-resolver.js'` | 刪除 —— 給 `generateTask` 傳 `apiPresetName` |
| `import { extractAllFunctionCalls, getResponseMessageContent } from '../function-call-runtime.js'` | 刪除 —— 讀 `result.toolCalls` 與 `result.assistantText` |
| `context.buildPresetAwarePromptMessages({ messages, envelopeOptions, runtimeWorldInfo })` | 刪除 —— `generateTask` 內部組裝 |
| `responseData = await sendOpenAIRequest('quiet', msgs, signal, { llmPresetName, apiSettingsOverride, tools, toolChoice, requestScope: 'extension_internal', functionCallOptions })` | `result = await context.generateTask({ taskMessages, llmPresetName, apiPresetName, tools, toolChoice, functionCallOptions, abortSignal })` |
| `calls = extractAllFunctionCalls(responseData, allowedNames)` | `calls = result.toolCalls.filter(c => allowedNames.has(c.name))` |
| `assistantText = getResponseMessageContent(responseData)` | `assistantText = result.assistantText` |

### 改造前 / 改造後

**改造前**（手動拼裝）:

```js
import { sendOpenAIRequest } from '../../openai.js';
import { resolveChatCompletionRequestProfile } from '../connection-manager/profile-resolver.js';
import { extractAllFunctionCalls } from '../function-call-runtime.js';

const { apiSettingsOverride, requestApi } = resolveChatCompletionRequestProfile({
    profileName: settings.connectionProfileName,
    defaultApi: context.mainApi || 'openai',
    defaultSource: context.chatCompletionSettings?.chat_completion_source || '',
});

const worldInfo = await context.resolveWorldInfoForMessages(messages, {
    type: 'quiet',
    fallbackToCurrentChat: true,
});

const promptMessages = context.buildPresetAwarePromptMessages({
    messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ],
    envelopeOptions: {
        includeCharacterCard: true,
        api: settings.presetName ? 'openai' : requestApi,
        promptPresetName: settings.presetName,
    },
    promptPresetName: settings.presetName,
    runtimeWorldInfo: worldInfo,
});

const responseData = await sendOpenAIRequest('quiet', promptMessages, abortSignal, {
    tools,
    toolChoice: 'auto',
    replaceTools: true,
    llmPresetName: settings.presetName,
    apiSettingsOverride,
    requestScope: 'extension_internal',
    functionCallOptions: { protocolStyle: TOOL_PROTOCOL_STYLE.JSON_SCHEMA },
});

const calls = extractAllFunctionCalls(responseData, allowedNames);
```

**改造後**(`generateTask`):

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ],
    includeCharacterCard: true,
    worldInfoSource: 'chat',
    apiPresetName: settings.connectionProfileName,
    llmPresetName: settings.presetName,
    tools,
    toolChoice: 'auto',
    functionCallMode: 'auto',
    functionCallOptions: { protocolStyle: TOOL_PROTOCOL_STYLE.JSON_SCHEMA },
    abortSignal,
});

const calls = result.toolCalls.filter(c => allowedNames.has(c.name));
```

### 注意事項

- `generateTask` 內部固定使用 `requestScope: 'extension_internal'`，你不再需要傳這個欄位。
- 傳了 `tools` 就隱含 `replaceTools: true`，沒有單獨的開關。
- 推薦 API 不再暴露 `apiSettingsOverride` 路徑。如果確實需要原始 override（進階用法），可以走 `connectionProfiles.resolve` 加底層 dispatcher，見 [底層參考](#底層參考)。

## 工具註冊

外掛可以透過 `getContext()` 將工具註冊到全域工具註冊表。註冊的工具會出現在主聊天的工具呼叫流程中——模型可以在正常對話中呼叫它們。

```js
const context = Luker.getContext();

context.registerFunctionTool({
    name: 'my_plugin_tool',
    displayName: 'My Tool',
    description: '執行某個有用的操作',
    parameters: {
        type: 'object',
        properties: {
            input: { type: 'string', description: '輸入文字' },
        },
        required: ['input'],
    },
    action: async (args) => {
        return `結果:${args.input}`;
    },
    formatMessage: (args) => {
        return `使用了工具,輸入:${args.input}`;
    },
    shouldRegister: async () => {
        return true;
    },
    stealth: false,
});
```

移除已註冊的工具：

```js
context.unregisterFunctionTool('my_plugin_tool');
```

工具相關方法：

| 方法 | 說明 |
|------|------|
| `context.registerFunctionTool(tool)` | 將工具註冊到全域註冊表 |
| `context.unregisterFunctionTool(name)` | 從全域註冊表移除工具 |
| `context.toolResult(parts)` | 建構攜帶文字與圖片內容區塊的工具結果 |
| `context.isToolCallingSupported()` | 檢查當前 API/模型是否支援工具呼叫 |
| `context.canPerformToolCalls(type)` | 檢查指定請求類型是否可以執行工具呼叫 |

::: warning 全域工具 vs 單次請求工具
`registerFunctionTool` 將工具新增到**全域註冊表**——它們在主聊天中可供模型呼叫。`generateTask` 的 `tools` 參數僅為**該次請求**提供工具，不影響全域註冊表。
:::

### 工具結果中的圖片

工具的 `action` 可以透過 `context.toolResult` 回傳文字與圖片：

```js
action: async (args) => {
    const dataUrl = await captureScreenshot(args);
    const [header, data] = dataUrl.split(',');
    const mimeType = header.slice(5, header.indexOf(';'));
    return context.toolResult([
        { type: 'text', text: '已截取畫面。' },
        { type: 'image', data, mimeType },
    ]);
},
```

文字區塊使用 `{ type: 'text', text }`，圖片區塊使用 `{ type: 'image', data, mimeType }`。`data` 為 base64 編碼，`mimeType` 為 `image/*` 類型，兩者均為必需。

回傳字串或其他 JSON 值時維持原有行為。僅在模型需要接收圖片內容時使用 `toolResult`。

供應商適配器會將內容區塊轉換為各自的請求格式：Claude 與 Gemini 在工具結果內攜帶圖片，OpenAI Responses 在工具輸出中攜帶圖片，OpenAI Chat Completions 相容供應商會將圖片放入緊隨工具結果的使用者訊息，純文字工具呼叫也會將圖片附帶在同一則使用者訊息中。同一工具在這些供應商上無需撰寫額外程式碼。

## 底層參考

下面這些是 `generateTask` 背後的底層原語。除非你的場景 `generateTask` 真的覆蓋不了 —— 例如需要在重試之間改寫請求或接入非標準管線 —— 否則不建議直接呼叫。

### 連線設定 （Connection Profile） 解析

Connection profile 是 Luker 連線管理員管理的一組**連線設定**（API 類型、模型、金鑰、代理等），與 chat completion preset **相互獨立**——前者描述「連到哪」，後者描述「按什麼參數生成」，可自由組合。

當外掛需要讓使用者從 connection profile 中挑一個發請求時（例如自帶「使用哪個 API 設定」的下拉選單），用 `context.connectionProfiles.list()` 填充 UI:

```js
context.connectionProfiles.list(): ConnectionProfile[]
```

::: info `connectionProfiles.resolve` 已不推薦外掛直接呼叫
有了 `generateTask`，你只需要傳 profile 的*名稱*(`apiPresetName`)，解析在內部完成。`resolve(...)` 仍保留以相容舊程式碼，但新程式碼不推薦使用。
:::

### sendOpenAIRequest

底層 LLM dispatcher。`generateTask` 內部對 OpenAI 家族的請求會呼叫它，前提是 提示詞組裝、世界書啟用、profile 解析已經在外層完成。

```js
import { sendOpenAIRequest } from '../../../openai.js';

const result = await sendOpenAIRequest('quiet', messages, signal, {
    tools,
    toolChoice: 'auto',
    replaceTools: true,
    llmPresetName,
    apiSettingsOverride,
    requestScope: 'extension_internal',
    functionCallOptions: { protocolStyle: 'json_schema' },
});
```

第一個參數 `'quiet'` 表示這是一個背景請求，不會出現在聊天 UI 中。

| 參數 | 用途 |
|------|------|
| `llmPresetName` | 載入 chat completion preset 來覆寫**生成參數**（溫度、top_p、frequency_penalty、max_tokens 等）。支援使用者預設名稱、內建預設參照（`context.presets.builtins.REFS.*`）或 `context.presets.builtins.CURRENT_PRESET_SENTINEL`。不影響連線欄位。 |
| `llmPresetOverride` | 僅本次請求生效的內聯聊天補全預設物件，以唯讀方式覆寫生成參數並略過連線欄位；優先序高於 `llmPresetName`。 |
| `apiPresetName` | 連線設定名稱。內部解析。如果同時傳了 `apiSettingsOverride`，以顯式 override 為準。 |
| `apiSettingsOverride` | 直接用物件覆寫連線設定（通常來自 `connectionProfiles.resolve`）。優先序高於 `apiPresetName`。 |
| `requestScope` | 設為 `'extension_internal'` 可跳過主聊天的 CHAT_COMPLETION 鉤子。 |

### buildPresetAwarePromptMessages

只做 提示詞組裝，不發請求。適合需要**預覽**組裝結果但不實際發送的場景（例如「展示將要發送的 prompt」工具）。

```js
const messages = context.buildPresetAwarePromptMessages({
    messages: [
        { role: 'system', content: taskSystemPrompt },
        { role: 'user', content: taskUserPrompt },
    ],
    envelopeOptions: {
        includeCharacterCard: true,
        api: 'openai',
        promptPresetName: llmPresetName,
    },
    promptPresetName: llmPresetName,
    runtimeWorldInfo: preResolvedWorldInfo,
});
```

它按照當前 prompt 預設的 `prompt_order` 排列訊息，可選地注入角色卡和世界書條目。組裝詳情見 [預設與提示詞](/zh-TW/development/extension-api/presets-and-prompts)。

### generateRaw

```ts
generateRaw(params: {
    prompt?: string,
    api?: string | null,
    instructOverride?: boolean,
    quietToLoud?: boolean,
    systemPrompt?: string,
    responseLength?: number | null,
    trimNames?: boolean,
    prefill?: string,
    jsonSchema?: object | null,
    llmPresetName?: string,
    apiPresetName?: string,
    apiSettingsOverride?: object | null,
    activity?: boolean | object,
}): Promise<string>
```

把字面量 `prompt` 發到當前後端，不涉及聊天歷史、世界書、角色卡或擴充提示詞。回傳後處理過的回應文字。用於工具型呼叫——標題化、分類、改寫——這時你想對輸入有完全控制。`activity` 預設為 `true`，即 `source: 'core:generate-raw'` 的全域隱式租約；傳入 `false` 可退出，或傳入租約選項物件覆寫設定。

### generateRawData

參數同 `generateRaw` 且同樣支援 `activity`，但回傳原始 API 回應物件而非後處理過的字串。當你需要 `generateRaw` 折疊掉的 `reasoning` 之類欄位時使用。

### generateQuietPrompt

```ts
generateQuietPrompt(params: {
    quietPrompt?: string,
    quietToLoud?: boolean,
    skipWIAN?: boolean,
    quietImage?: string | null,
    quietName?: string | null,
    responseLength?: number | null,
    forceChId?: number | null,
    jsonSchema?: object | null,
    removeReasoning?: boolean,
    trimToSentence?: boolean,
    llmPresetName?: string,
    llmPresetOverride?: object | null,
}): Promise<string>
```

執行一次「quiet」生成，會復用實時聊天上下文（歷史、persona、世界書等），但把 `quietPrompt` 注入為最後一條 user 指令。除非設了 `quietToLoud`，否則結果會靜默回傳。

| 參數 | 說明 |
|------|------|
| `quietPrompt` | 注入為最後一條 user 訊息的 user 端指令 |
| `quietToLoud` | 為 `true` 時，結果顯示在聊天中，而非靜默回傳 |
| `skipWIAN` | 跳過世界書 / 作者註記注入 |
| `quietImage` | 多模態呼叫的圖像 data URL |
| `quietName` | 發送者名稱（預設為 `'System:'`） |
| `responseLength` | 僅為這次呼叫覆寫 max tokens |
| `forceChId` | 群組聊天中，綁定到特定成員的 persona |
| `jsonSchema` | 結構化輸出 schema；結果會變成序列化 JSON |
| `removeReasoning` | 依當前範本剝除推理區塊 |
| `trimToSentence` | 截到最後一個完整句子 |
| `llmPresetName` | 僅本次呼叫生效的唯讀聊天補全預設名稱或內建參照，用於提示詞組裝與請求發送，不修改全域設定 |
| `llmPresetOverride` | 僅本次呼叫生效的內聯唯讀聊天補全預設物件，優先序高於 `llmPresetName`，不修改全域設定 |

`context.generate(type, options, dryRun)` 同樣支援在 `options` 中傳入 `llmPresetName` 與 `llmPresetOverride`，`GENERATION_AFTER_COMMANDS` 監聽器亦可在 `params` 上為目前回合指定這兩個欄位。兩種方式均不修改全域 `oai_settings`、不操作 `#settings_preset_openai`，也不觸發預設變更事件。

### generateRaw vs generateQuietPrompt

| | `generateRaw` | `generateQuietPrompt` |
|------|------|------|
| 聊天上下文 | 繞過 | 復用 |
| 世界書 | 關 | 應用（除非 `skipWIAN`） |
| 角色卡 | 關 | 應用 |
| 用途 | 獨立工具型（標題、分類） | 側欄 / 沉默的 in-character 生成 |

### sendStreamingRequest

```ts
sendStreamingRequest(type: string, data: object, options?: object): AsyncGenerator
```

`sendOpenAIRequest` 的串流版本。中止訊號已中止時擲出。觸發 `event_types.GENERATION_BEFORE_API_REQUEST`，`stream: true`，這樣外掛可以在發送前修改請求。回傳一個 async generator。

### sendGenerationRequest

```ts
sendGenerationRequest(type: string, data: object, options?: object): Promise<object>
```

非串流的底層 dispatcher。依 `mainApi` 路由到合適的發送器（`sendOpenAIRequest`、`generateHorde` 或 text-completion 後端）。多數外掛不需要這個——`generateTask` 已涵蓋常見場景。

### stopGeneration

```ts
stopGeneration(): boolean
```

取消進行中的生成。中止活躍的 controller、消除進度通知，並回傳是否真的停了什麼。

### streamingProcessor

```ts
context.streamingProcessor: StreamingProcessor | null
```

進行中串流生成的實時 handle。沒有活躍串流時為 `null`。可讀取它以偵測或檢視進行中的串流；不要直接突變。

## Service 類別

class-as-namespace 輔助類別暴露不經 `Generate` 的請求生命週期。需要對 chat-completion 或 text-completion 後端做直接控制（例如自訂重試邏輯、自訂 token 計算）時使用。

### ChatCompletionService

```ts
ChatCompletionService.createRequestData(custom: object): object
ChatCompletionService.sendRequest(
    data: object,
    extractData?: boolean,
    signal?: AbortSignal,
    requestOptions?: { activity?: boolean | object },
): Promise<{ content, reasoning } | object | (() => AsyncGenerator)>
ChatCompletionService.processRequest(
    requestData: object,
    options: { presetName?: string, activity?: boolean | object },
    extractData?: boolean,
    signal?: AbortSignal,
): Promise<...>
```

包裹 `/api/backends/chat-completions/generate` 端點。`processRequest` 透過 `getPresetManager('openai')` 加上具名預設應用。

非串流回傳 `{ content, reasoning }`（`extractData: false` 時回傳原始 JSON）。串流回傳一個 async-generator factory，產出 `{ text, swipes, state }`。

`sendRequest` 透過 `requestOptions`、`processRequest` 透過 `options.activity` 均預設附帶 `source: 'core:custom-request'` 的全域隱式租約，該引數不會序列化進請求體；傳入 `false` 可退出，傳入物件可覆寫租約欄位。串流請求分階段持有租約：建立 SSE 連線期間由 `sendRequest` 持有，隨後僅在呼叫並疊代回傳的 async-generator factory 時才申請租約並在 `finally` 中釋放。

### TextCompletionService

```ts
TextCompletionService.createRequestData({ stream, prompt, ... }): object
TextCompletionService.sendRequest(data, extractData?, signal?, requestOptions?): Promise<...>
TextCompletionService.constructPrompt(prompt: ChatMessage[], instructPreset, instructSettings): string
TextCompletionService.processRequest(requestData, options, extractData?, signal?): Promise<...>
```

`ChatCompletionService` 對 text-completion 後端的鏡像，具備相同的 `requestOptions.activity`、`processRequest` 的 `options.activity` 以及串流分段租約行為，`requestOptions` 不會進入請求體。`constructPrompt` 把聊天訊息陣列格式化為單一的 instruct 格式字串。

### ConnectionManagerRequestService

```ts
ConnectionManagerRequestService.sendRequest(
    profileId: string,
    prompt: string | ChatMessage[],
    maxTokens: number,
    custom?: { stream?, signal?, extractData?, includePreset?, includeInstruct?, instructSettings? },
    overridePayload?: object,
): Promise<{ content, reasoning } | AsyncGenerator>

ConnectionManagerRequestService.constructPrompt(prompt, profileId, instructSettings?): string
ConnectionManagerRequestService.getSupportedProfiles(): Profile[]
ConnectionManagerRequestService.getProfile(profileId): Profile | null
ConnectionManagerRequestService.getProfileIcon(profileId?): string
ConnectionManagerRequestService.getAllowedTypes(): { openai, textgenerationwebui }
```

不論 UI 中當前激活的是哪個 profile，均按 id 透過某個 Connection Manager profile 發送一次生成。Connection Manager 擴充功能停用時擲出 `'Connection Manager is not available'`。

```js
const ctx = Luker.getContext();
const result = await ctx.ConnectionManagerRequestService.sendRequest(
    settings.profileId,
    [
        { role: 'system', content: 'You are a translator.' },
        { role: 'user', content: 'Hello, world!' },
    ],
    256,
    { signal: controller.signal },
);
console.log(result.content);
```

::: tip generateTask vs Service 類別
`generateTask` 在一次呼叫中涵蓋了 profile 解析 + 提示詞組裝 + WI 啟用 + 家族分派。只有當你需要對訊息建構做明確控制（例如原始 text-completion 字串），或想完全繞過提示詞結構 / WI 時，才使用 Service 類別。
:::

## 回應輔助函式

### extractMessageFromData

```ts
extractMessageFromData(data: object | string): string
```

從後端回應物件中提取 assistant 文字。會處理不同後端（OpenAI、Anthropic、Cohere、KoboldAI、NovelAI 等）回傳的多種結構。傳入字串時原樣回傳。

當你使用 `sendGenerationRequest` 或未經預先提取的 service-class 輸出時用它。

### getChatCompletionModel

```ts
getChatCompletionModel(): string
```

回傳當前為 chat completion 選定的模型識別碼（例如 `'claude-opus-4-7'`、`'gpt-4o'`）。從當前活躍 connection profile 的設定讀取。
