# 生成请求

发送 LLM 请求、向全局工具注册表注册工具、解析连接配置的相关 API。

## 发送 LLM 请求

推荐使用 `context.generateTask` —— 一次调用同时处理 profile 解析、世界书激活、prompt 组装、分发与响应归一化。Luker 内置的 search-tools、completion-preset-assistant、character-editor-assistant、记忆图、orchestrator 均通过它发起 LLM 请求。第三方插件也应该用这个 API，而不是自己拼装 `sendOpenAIRequest` + `buildPresetAwarePromptMessages` + `connectionProfiles.resolve`。

::: info 为什么要统一成一个 API
手动拼装意味着每个插件均得自行实现 profile 解析、世界书激活、家族分发（openai vs kobold/novel/textgen）、响应解析。`generateTask` 把这些均收敛到一处，无论底层 API 家族是哪种，均返回归一化的结果结构。
:::

### 快速开始

最简单的纯文本请求 —— 自动遵循当前 prompt preset、角色卡和聊天世界书：

```js
const context = Luker.getContext();

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '你是一个翻译助手。' },
        { role: 'user', content: '把这句话翻译成法语:hello world。' },
    ],
    worldInfoSource: 'chat',  // 基于当前聊天历史激活世界书
    abortSignal: controller.signal,
});

console.log(result.assistantText);
```

### 选项参考

```ts
context.generateTask({
    taskMessages: Array<{role, content, ...}>,   // 必填:system / user / assistant / tool 消息
    includeCharacterCard?: boolean = true,        // 是否在提示词结构中带上角色卡
    worldInfoSource?: 'none' | 'task' | 'chat' | 'custom' = 'none',
    customWorldInfoMessages?: Array | null = null, // worldInfoSource 为 'custom' 时必填
    runtimeWorldInfo?: object | null = null,      // 已预解析的快照,会跳过激活流程
    forceWorldInfoResimulate?: boolean = false,
    worldInfoType?: string = 'quiet',
    postActivationHook?: (snapshot: object) => object | null, // 注入前修改激活后的世界书快照
    apiPresetName?: string = '',                  // 连接配置名(例如 'claude')
    llmPresetName?: string = '',                  // chat completion preset 名(例如 'low-temp')
    tools?: Array | null = null,                  // OpenAI 风格的工具定义
    toolChoice?: 'auto' | 'required' | 'none' | object = 'auto',
    jsonSchema?: object | null = null,            // 结构化输出模式(与 tools 互斥)
    functionCallMode?: 'auto' | 'native' | 'prompt_xml' = 'auto',
    functionCallOptions?: object | null = null,   // 例如 { protocolStyle, requiredFunctionName }
    abortSignal?: AbortSignal | null = null,
    substituteMacros?: boolean = true,            // 解析 taskMessages.content 中的 {{...}}；编辑器类流程需关闭
    activity?: boolean | object = true,           // 默认附带全局隐式活动租约；传入 false 退出或传入对象覆盖配置
}): Promise<{
    assistantText: string,
    toolCalls: Array<{ name, args, raw }>,
    jsonData: any,                  // jsonSchema 模式成功时填充
    reasoning: string | null,
    finishReason: string | null,
    usage: object | null,
    raw: any,                       // 发送方原始响应(供高级排错用)
}>
```

`assistantText` 在 `generateTask` resolve 之前会经过正则处理：带 `pluginLanes: ['reply']` 的规则会在归一化之后就改写返回的文本。详见[正则规则作用范围](/zh-CN/features/regex-scope)。

### `worldInfoSource` 模式

| 取值 | 含义 |
|------|------|
| `'none'`（默认） | 跳过世界书激活。适合已经预先解析好 `runtimeWorldInfo` 或本任务根本不需要世界书的场景。 |
| `'task'` | 基于 `taskMessages` 激活。任务自身驱动 WI 匹配时用。 |
| `'chat'` | 基于当前聊天历史激活（内部使用 `fallbackToCurrentChat: true`）。 |
| `'custom'` | 基于你显式提供的 `customWorldInfoMessages` 激活。 |

如果已经有解析好的 WI 快照（例如重试循环中缓存了一份），直接传 `runtimeWorldInfo` 并把 `worldInfoSource` 设成 `'none'`，可以跳过重复激活。

`postActivationHook` 在世界书激活后、提示词组装前执行。它接收归一化后的快照（`worldInfoBeforeEntries`、`worldInfoAfterEntries`、`worldInfoDepth` 等字段），返回要注入的版本。`runtimeWorldInfo` 短路解析时不会执行该钩子。

### 宏替换

`substituteMacros` 默认为 `true`，`generateTask` 会在拼装前对每条 task 消息的字符串 `content` 跑一遍 `substituteParams`。这样插件请求里也能解析跟主聊天路径一致的 <span v-pre>`{{...}}`</span> 宏 —— 包括 Luker 内置宏（<span v-pre>`{{user}}`</span>、<span v-pre>`{{char}}`</span>、<span v-pre>`{{persona}}`</span>、<span v-pre>`{{datetime}}`</span>、<span v-pre>`{{random:a,b}}`</span> 等）和经由同一引擎注册的扩展宏（例如 MagVarUpdate 的 <span v-pre>`{{getvar::}}`</span> 系列）。

带副作用的宏（<span v-pre>`{{setvar::}}`</span>、<span v-pre>`{{addvar::}}`</span>、<span v-pre>`{{incvar::}}`</span>、<span v-pre>`{{decvar::}}`</span>、<span v-pre>`{{deletevar::}}`</span>）会通过 `skipSideEffects: true` 直接剥除，否则插件每次请求均会重新触发这些写入并污染 `chat_metadata.variables`。

#### 何时应该关闭

对于**编辑/创作类**流程，把 `substituteMacros` 设为 `false`：这些场景下 AI 的工作是阅读或编辑含有 <span v-pre>`{{...}}`</span> 字面量的源文本，如果 <span v-pre>`{{user}}`</span> 在 AI 看到之前就被展开，模型就没办法对源模板做对比、diff 或修改了。

代码库里现有的具体例子：

- 角色卡编辑器 —— AI 在改包含 <span v-pre>`{{user}}`</span> / <span v-pre>`{{char}}`</span> 占位符的卡字段。
- 世界书 diff 分析 —— diff payload 里的世界书条目里那些 <span v-pre>`{{...}}`</span> 本身就是分析对象。
- 预设编辑器 —— AI 在改给最终用户使用的提示词预设正文，正文里携带 <span v-pre>`{{...}}`</span> 宏。
- CardApp Studio AI —— 对话里可能引用源文本片段供助手修改。

判断原则：

- AI 在**生产**最终展示给用户的内容 → 保持 `substituteMacros: true`。
- AI 在**阅读或编辑**含有 <span v-pre>`{{...}}`</span> 占位符的源文本 → 显式 `substituteMacros: false`。

### 工具调用

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '只能通过工具调用返回结果。' },
        { role: 'user', content: '搜一下:claude opus 4 release notes。' },
    ],
    worldInfoSource: 'none',
    tools: [{
        type: 'function',
        function: {
            name: 'search_web',
            description: '搜索网页获取信息。',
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
    console.log(call.name, call.args);  // args 已经解析成对象
}
```

`result.toolCalls` 始终是 `{ name, args, raw }` 数组。`args` 已经被解析成对象，不用再 `JSON.parse`。`raw` 是发送方返回的原始 tool-call 对象，需要原始 `id` 时可用。

#### 强制单一函数

如果想让模型必须调用某个特定函数：

```js
toolChoice: { type: 'function', function: { name: 'my_fn' } },
functionCallOptions: { requiredFunctionName: 'my_fn' },
```

#### 函数调用模式

| 模式 | 何时选用 |
|------|----------|
| `'auto'` | 默认值。遵循解析后连接配置的纯文本函数调用设置：提供 `apiPresetName` 时按对应配置，否则遵循当前连接；开启时使用 `'prompt_xml'`，否则使用 `'native'`。 |
| `'native'` | 强制使用原生工具调用（例如 OpenAI tools / Anthropic tool_use）。 |
| `'prompt_xml'` | 强制使用纯文本 XML 工具调用，将工具定义嵌入 system prompt —— 适合不支持原生工具调用的模型。 |

### 结构化输出 （JSON Schema）

非工具的结构化输出：

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '把用户信息以 JSON 形式返回。' },
        { role: 'user', content: 'Alice,32 岁,软件工程师。' },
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

`tools` 与 `jsonSchema` 互斥，只能传其中一个。

### 错误处理

所有失败均抛 `GenerateTaskError`，在 `context.GenerateTaskError` 暴露：

```js
try {
    await context.generateTask({ ... });
} catch (error) {
    if (error instanceof context.GenerateTaskError) {
        console.warn('generateTask failed:', error.code, error.message);
        if (error.code === 'rate_limit') {
            // 退避后重试
        }
    }
    throw error;
}
```

| `code` | 含义 |
|--------|------|
| `aborted` | 通过 `abortSignal` 主动中止。 |
| `network` | 网络层失败（DNS、ECONNREFUSED 等）。 |
| `auth_missing` | 鉴权错误（401、缺 API key）。 |
| `rate_limit` | 触发限流（429）。 |
| `invalid_input` | 选项不合法（例如同时传了 `tools` 和 `jsonSchema`，或 `worldInfoSource:'custom'` 但未传 `customWorldInfoMessages`）。 |
| `unsupported_api` | 解析出的请求 API 在运行时不支持。 |
| `capability_conflict` | 不可重试的服务商或模型能力冲突，例如所解析模型不支持当前参数或功能组合，或发送方返回了 `nonRetryable` 错误；同时设置 `error.nonRetryable = true`，并在存在时保留 `error.status`。 |
| `stream_unavailable` | 解析后的请求 API 不支持通过 `generateTaskStream` 流式输出（kobold / koboldhorde / novel / textgenerationwebui）。 |
| `tool_call_parse` | 模型返回的 tool call `arguments` 无法 `JSON.parse`。 |
| `json_schema_violation` | `jsonSchema` 模式校验失败。 |
| `no_response` | 发送方没返回可用内容。 |
| `unknown` | 未分类失败的兜底。 |

`error.cause` 在可用时携带原始底层错误；`error.details` 携带诊断上下文（例如 `tool_call_parse` 时被拒的 `rawArgs`）。

### 端到端示例

一个搜索代理 —— 遵循用户选择的连接配置、循环工具调用直到模型给出最终结果、支持取消：

```js
const context = Luker.getContext();
const settings = extension_settings.my_search_agent;

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: '你是搜索代理,只能用 search_web。' },
        { role: 'user', content: userQuery },
    ],
    worldInfoSource: 'chat',          // 基于当前聊天激活 WI
    apiPresetName: settings.connectionProfileName,  // 用户选择的,例如 'claude'
    llmPresetName: settings.presetName,             // 用户选择的,例如 'low-temp'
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

### 传输方式

`generateTask` 根据解析后预设的 `stream_openai` 字段决定底层走 SSE 还是一次性 POST：

- 命名的 `llmPresetName`（留空时回退到当前选中的 chat completion 预设）`stream_openai: true` → SSE 传输。慢速上游用得到，避免 HTTP 连接超时；服务端逐帧累积后拼成完整终态，调用方仍然只看到 `Promise<terminal>`。
- `stream_openai: false` → 一次性 POST。整个响应在一个 body 里返回。

无论走哪种方式，返回形态完全一致。**调用方不需要设传输开关**，用户在预设里的选择就是真相来源。非 OpenAI 族（kobold / koboldhorde / novel / textgenerationwebui）始终走一次性 POST。

如果你需要**实时渲染 token**，那是另一回事——和传输无关，要走下一节的 `generateTaskStream`。

### 流式响应

`generateTask` 不管走哪种传输均返回终态结果。如果交互式场景需要在模型生成过程中实时渲染 token，请使用 `context.generateTaskStream`——它返回一对 split-stream：一个用于消费 delta 增量的 `AsyncIterable`，以及一个 `Promise` 用于获得与 `generateTask` 相同形态的终态结果。它始终走 OpenAI 族的流式 sender，不读取预设的 `stream_openai` 字段，因为「消费 chunk」本身就是调用方明确表达的诉求。

```js
const { stream, result } = context.generateTaskStream({
    taskMessages: [
        { role: 'system', content: 'You are a translator.' },
        { role: 'user', content: 'Translate this text into French: hello world.' },
    ],
    apiPresetName: settings.connectionProfileName,
    abortSignal: controller.signal,
});

// 可选:消费增量 chunk
for await (const chunk of stream) {
    if (chunk.type === 'text')      ui.appendAnswer(chunk.delta);
    if (chunk.type === 'reasoning') ui.appendThinking(chunk.delta);
}

// 终态 result —— 形态与 generateTask 完全一致
const final = await result;
console.log(final.assistantText, final.toolCalls);
```

#### Chunk 类型

```ts
type StreamChunk =
    | { type: 'text';      delta: string }
    | { type: 'reasoning'; delta: string };
```

- `text` —— assistant 文本增量。按到达顺序拼接所有 `text.delta` 等于 `final.assistantText`。
- `reasoning` —— 推理/思考增量（Claude thinking 块、OpenAI o 系列 reasoning、Gemini thought summaries）。拼接所有 `reasoning.delta` 等于 `final.reasoning`。

`type` 是一个开放的判别字段。请用 `switch (chunk.type)` 配合 `default` 分支静默忽略未知类型，这样未来扩展（如 `citation_added`）不会破坏现有消费方。

#### 兼容矩阵

| 模式 | 流式行为 |
|------|----------|
| 纯文本 | 完全支持。text 与 reasoning delta 通过 `stream` 到达，终态 `result` 同样持有归一化后的完整内容。 |
| `tools` | 支持。模型直接输出工具调用时 `stream` 通常不会 yield 任何 chunk；终态 `result.toolCalls` 携带解析后的结构。 |
| `jsonSchema` | 支持。`stream` 以 text delta 形式输出 JSON 文本（partial JSON，中途不可 parse）；终态 `result.jsonData` 拿到解析后的对象。适用于只需要最终结构化结果，但又想用流式传输保持长连接活跃以避免超时的场景。 |
| `requestApi !== 'openai'` | 抛 `GenerateTaskError({ code: 'stream_unavailable' })`。 |

#### 取消与错误传播

`abortSignal` 用于取消请求。signal 触发时，**同一个 `GenerateTaskError({ code: 'aborted' })` 实例**会同时拒绝 `stream`（终止进行中的 `for await`）和 `result`。网络、鉴权及其他运行时错误同样遵循"同实例"约定 —— 在任一侧 catch 即可。

从 `for await (const chunk of stream)` 中 `break` **不会**取消底层 HTTP 请求，只是停止本地消费。如需中止上游模型调用，请触发 `abortSignal`。

#### 不消费 stream 的情况

直接 `await result` 也是合法的。在任何消费方挂接之前到达的增量会被丢弃（不为延迟消费缓存），但内部累加器仍会构造出完整的终态 `result`。当你只想拿响应形态、不需要逐 token 渲染时使用这种模式。

### resolveTaskAi

按 Luker 统一回退链路解析插件 LLM 任务实际使用的连接配置（`apiPresetName`）与提示词预设（`llmPresetName`），插件无需直接读取 `extensionSettings.connectionManager`。

```ts
context.resolveTaskAi(options?: {
    role?: 'auxiliary' | 'main';     // 默认：'auxiliary'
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

- **`role: 'auxiliary'`（默认）** —— 适用于后台辅助任务（记忆图抽取、联网搜索、AI 迭代等）：
  - 连接按「单任务覆写 `ownConnection` → 插件默认 `pluginConnection` → 回退项 `fallbackConnection` → 全局后台辅助模型（`connectionManager.auxiliaryProfile`）→ 当前主对话连接（`''`，`connectionSource: 'main'`）」依次解析。
  - 预设按「单任务覆写 `ownPreset` → 插件默认 `pluginPreset` → 回退项 `fallbackPreset` → 全局后台预设覆写（`connectionManager.auxiliaryPreset`）→ 官方内置干净预设（`defaultBuiltin` 或 `plugin-only`）」依次解析，避免后台任务留空时误用主对话 RP 预设。
- **`role: 'main'`** —— 适用于主笔或导演任务：
  - 连接按「`ownConnection` → `pluginConnection` → 当前主对话连接」解析，不继承全局后台辅助模型。
  - 预设按「`ownPreset` → `pluginPreset` → `defaultBuiltin`（若指定）或当前主对话预设（`''`）」解析。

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

### 后台活动保护

`generateTask` 与 `generateTaskStream` 均接受 `activity` 选项，默认为 `true`：

- **`true`** —— 默认值。自动申请一条全局隐式活动租约，字段为 `source: 'core:generate-task'`、`scope: 'global'`、`ambient: true`、`guardUnload: true`、`keepAlive: true`，在请求进行期间维持浏览器离开页面提醒与移动端后台保活，但不触发应用内切换聊天确认。
- **`false`** —— 本次调用不自动申请活动租约。
- **纯对象** —— 覆盖默认租约选项中的任意字段：`source`、`label`、`scope`、`guardUnload`、`guardChatSwitch`、`keepAlive`、`ambient`、`onCancel`。若传入 `scope: 'chat'`，同时会纳入应用内切换聊天确认保护。

对于 `generateTaskStream`，租约从调用开始持续持有，直至终态 `result` 解决或拒绝为止。详见[插件集成 → 后台活动保护](/zh-CN/development/extension-api/plugin-integration#后台活动保护)。

## 消息接管

对于希望由插件直接产出助理消息、而非引导主 LLM 的场景，参见 **[消息接管 API](./message-takeover.md)**。该 API 允许插件接管消息体的完整产出过程，跳过主 LLM 调用。

## 迁移手册

如果你的插件以前直接调 `sendOpenAIRequest`，这里是平移指引。

### 映射表

| 旧 | 新 |
|----|----|
| `import { sendOpenAIRequest } from '../../openai.js'` | 用 `context.generateTask`（无需 import） |
| `import { resolveChatCompletionRequestProfile } from '../connection-manager/profile-resolver.js'` | 删除 —— 给 `generateTask` 传 `apiPresetName` |
| `import { extractAllFunctionCalls, getResponseMessageContent } from '../function-call-runtime.js'` | 删除 —— 读 `result.toolCalls` 和 `result.assistantText` |
| `context.buildPresetAwarePromptMessages({ messages, envelopeOptions, runtimeWorldInfo })` | 删除 —— `generateTask` 内部组装 |
| `responseData = await sendOpenAIRequest('quiet', msgs, signal, { llmPresetName, apiSettingsOverride, tools, toolChoice, requestScope: 'extension_internal', functionCallOptions })` | `result = await context.generateTask({ taskMessages, llmPresetName, apiPresetName, tools, toolChoice, functionCallOptions, abortSignal })` |
| `calls = extractAllFunctionCalls(responseData, allowedNames)` | `calls = result.toolCalls.filter(c => allowedNames.has(c.name))` |
| `assistantText = getResponseMessageContent(responseData)` | `assistantText = result.assistantText` |

### 改造前 / 改造后

**改造前**（手动拼装）:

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

**改造后**(`generateTask`):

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

### 注意事项

- `generateTask` 内部固定使用 `requestScope: 'extension_internal'`，你不再需要传这个字段。
- 传了 `tools` 就隐含 `replaceTools: true`，没有单独的开关。
- 推荐 API 不再暴露 `apiSettingsOverride` 路径。如果确实需要原始 override（高级用法），可以走 `connectionProfiles.resolve` 加底层 dispatcher，见 [底层参考](#底层参考)。

## 工具注册

插件可以通过 `getContext()` 将工具注册到全局工具注册表。注册的工具会出现在主聊天的工具调用流程中——模型可以在正常对话中调用它们。

```js
const context = Luker.getContext();

context.registerFunctionTool({
    name: 'my_plugin_tool',
    displayName: 'My Tool',
    description: '执行某个有用的操作',
    parameters: {
        type: 'object',
        properties: {
            input: { type: 'string', description: '输入文本' },
        },
        required: ['input'],
    },
    action: async (args) => {
        return `结果:${args.input}`;
    },
    formatMessage: (args) => {
        return `使用了工具,输入:${args.input}`;
    },
    shouldRegister: async () => {
        return true;
    },
    stealth: false,
});
```

移除已注册的工具：

```js
context.unregisterFunctionTool('my_plugin_tool');
```

工具相关方法：

| 方法 | 说明 |
|------|------|
| `context.registerFunctionTool(tool)` | 将工具注册到全局注册表 |
| `context.unregisterFunctionTool(name)` | 从全局注册表移除工具 |
| `context.toolResult(parts)` | 构造携带文本与图片内容块的工具结果 |
| `context.isToolCallingSupported()` | 检查当前 API/模型是否支持工具调用 |
| `context.canPerformToolCalls(type)` | 检查指定请求类型是否可以执行工具调用 |

::: warning 全局工具 vs 单次请求工具
`registerFunctionTool` 将工具添加到**全局注册表**——它们在主聊天中可供模型调用。`generateTask` 的 `tools` 参数仅为**该次请求**提供工具，不影响全局注册表。
:::

### 工具结果中的图片

工具的 `action` 可以通过 `context.toolResult` 返回文本与图片：

```js
action: async (args) => {
    const dataUrl = await captureScreenshot(args);
    const [header, data] = dataUrl.split(',');
    const mimeType = header.slice(5, header.indexOf(';'));
    return context.toolResult([
        { type: 'text', text: '已截取屏幕。' },
        { type: 'image', data, mimeType },
    ]);
},
```

文本块使用 `{ type: 'text', text }`，图片块使用 `{ type: 'image', data, mimeType }`。`data` 为 base64 编码，`mimeType` 为 `image/*` 类型，两者均为必需。

返回字符串或其他 JSON 值时保持原有行为。仅在模型需要接收图片内容时使用 `toolResult`。

供应商适配器会将内容块转换为各自的请求格式：Claude 与 Gemini 在工具结果内携带图片，OpenAI Responses 在工具输出中携带图片，OpenAI Chat Completions 兼容供应商会将图片放入紧随工具结果的用户消息，纯文本工具调用也会将图片附带在同一条用户消息中。同一工具在这些供应商上无需编写额外代码。

## 底层参考

下面这些是 `generateTask` 背后的底层原语。除非你的场景 `generateTask` 真的覆盖不了 —— 例如需要在重试间改写请求或接入非标准管道 —— 否则不建议直接调用。

### 连接配置 （Connection Profile） 解析

Connection profile 是 Luker 连接管理器管理的一组**连接配置**（API 类型、模型、密钥、代理等），与 chat completion preset **相互独立**——前者描述「连到哪」，后者描述「按什么参数生成」，可自由组合。

当插件需要让用户从 connection profile 中挑一个发请求时（例如自带「使用哪个 API 配置」的下拉框），用 `context.connectionProfiles.list()` 填充 UI:

```js
context.connectionProfiles.list(): ConnectionProfile[]
```

::: info `connectionProfiles.resolve` 已不推荐插件直接调用
有了 `generateTask`，你只需要传 profile 的*名称*(`apiPresetName`)，解析在内部完成。`resolve(...)` 仍保留以兼容旧代码，但新代码不推荐用。
:::

### sendOpenAIRequest

底层 LLM dispatcher。`generateTask` 内部对 OpenAI 家族的请求会调用它，前提是 提示词组装、世界书激活、profile 解析已经在外层完成。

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

第一个参数 `'quiet'` 表示这是一个后台请求，不会出现在聊天 UI 中。

| 参数 | 用途 |
|------|------|
| `llmPresetName` | 加载 chat completion preset 来覆盖**生成参数**（温度、top_p、frequency_penalty、max_tokens 等）。支持用户预设名、内置预设引用（`context.presets.builtins.REFS.*`）或 `context.presets.builtins.CURRENT_PRESET_SENTINEL`。不影响连接字段。 |
| `llmPresetOverride` | 仅本次请求生效的内联聊天补全预设对象，以只读方式覆盖生成参数并忽略连接字段；优先级高于 `llmPresetName`。 |
| `apiPresetName` | 连接配置名。内部解析。如果同时传了 `apiSettingsOverride`，以显式 override 为准。 |
| `apiSettingsOverride` | 直接用对象覆盖连接设置（通常来自 `connectionProfiles.resolve`）。优先级高于 `apiPresetName`。 |
| `requestScope` | 设为 `'extension_internal'` 可跳过主聊天的 CHAT_COMPLETION 钩子。 |

### buildPresetAwarePromptMessages

只做 提示词组装，不发请求。适合需要**预览**组装结果但不实际发送的场景（例如「展示将要发送的 prompt」工具）。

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

它按照当前 prompt 预设的 `prompt_order` 排列消息，可选地注入角色卡和世界书条目。组装详情见 [预设与提示词](/zh-CN/development/extension-api/presets-and-prompts)。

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

把字面量 `prompt` 直接发给当前后端，不涉及聊天历史、世界书、角色卡或扩展 prompt。返回经过后处理的响应文本。适合工具类调用——拟标题、分类、改写——这种你想完全控制输入的场景。`activity` 默认为 `true`，即 `source: 'core:generate-raw'` 的全局隐式租约；传入 `false` 可退出，或传入租约选项对象覆盖配置。

### generateRawData

参数与 `generateRaw` 相同且同样支持 `activity`，但返回原始 API 响应对象而非后处理后的字符串。当你需要 `generateRaw` 折叠掉的 `reasoning` 之类字段时使用。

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

执行一次「quiet」生成，复用当前聊天上下文（历史、persona、世界书等），同时把 `quietPrompt` 作为最后一条用户指令注入。结果默认静默返回，除非设置 `quietToLoud`。

| 参数 | 说明 |
|------|------|
| `quietPrompt` | 作为最后一条用户消息注入的用户侧指令 |
| `quietToLoud` | 为 `true` 时把结果显示在聊天里而非静默返回 |
| `skipWIAN` | 跳过世界书 / Author's Note 注入 |
| `quietImage` | 多模态调用使用的图片 data URL |
| `quietName` | 发送者名称（默认 `'System:'`） |
| `responseLength` | 仅本次调用覆盖最大 token 数 |
| `forceChId` | 群聊中绑定到特定成员的 persona |
| `jsonSchema` | 结构化输出 schema；结果变成序列化 JSON |
| `removeReasoning` | 按当前模板剥离 reasoning 块 |
| `trimToSentence` | 截到最后一个完整句子 |
| `llmPresetName` | 仅本次调用生效的只读聊天补全预设名称或内置引用，用于提示词组装与请求发送，不修改全局设置 |
| `llmPresetOverride` | 仅本次调用生效的内联只读聊天补全预设对象，优先级高于 `llmPresetName`，不修改全局设置 |

`context.generate(type, options, dryRun)` 同样支持在 `options` 中传入 `llmPresetName` 与 `llmPresetOverride`，`GENERATION_AFTER_COMMANDS` 监听器也可在 `params` 上为当前回合指定这两个字段。两种方式均不修改全局 `oai_settings`、不操作 `#settings_preset_openai`，也不触发预设变更事件。

### generateRaw vs generateQuietPrompt

| | `generateRaw` | `generateQuietPrompt` |
|------|------|------|
| 聊天上下文 | 跳过 | 复用 |
| 世界书 | 关 | 应用（除非 `skipWIAN`） |
| 角色卡 | 关 | 应用 |
| 适用场景 | 独立工具（标题、分类） | 边栏 / 静默的角色内生成 |

### sendStreamingRequest

```ts
sendStreamingRequest(type: string, data: object, options?: object): AsyncGenerator
```

`sendOpenAIRequest` 的流式对应版本。中止信号已被中止时会抛错。会触发 `event_types.GENERATION_BEFORE_API_REQUEST`，`stream: true`，让插件在发送前修改请求。返回一个异步 generator。

### sendGenerationRequest

```ts
sendGenerationRequest(type: string, data: object, options?: object): Promise<object>
```

非流式底层 dispatcher。按 `mainApi` 路由到对应 sender（`sendOpenAIRequest`、`generateHorde` 或 text-completion 后端）。大多数插件不需要——`generateTask` 已经覆盖了常见场景。

### stopGeneration

```ts
stopGeneration(): boolean
```

取消进行中的生成。中止活动 controller、关闭进度通知，返回是否真的停掉了什么。

### streamingProcessor

```ts
context.streamingProcessor: StreamingProcessor | null
```

进行中流式生成的活引用。无活动流时为 `null`。可用于探测或检视进行中的流；不要直接修改它。

## Service 类

「类即命名空间」的辅助类，暴露请求生命周期，绕开 `Generate`。当你需要直接控制 chat-completion 或 text-completion 后端时使用（例如自定义重试逻辑、自定义 token 计费）。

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

封装 `/api/backends/chat-completions/generate` 端点。`processRequest` 通过 `getPresetManager('openai')` 增加了具名预设的应用。

非流式返回 `{ content, reasoning }`（`extractData: false` 时返回原始 JSON）。流式返回一个产出 `{ text, swipes, state }` 的异步 generator 工厂。

`sendRequest` 通过 `requestOptions`、`processRequest` 通过 `options.activity` 均默认附带 `source: 'core:custom-request'` 的全局隐式租约，该参数不会序列化进请求体；传入 `false` 可退出，传入对象可覆盖租约字段。流式请求分阶段持有租约：建立 SSE 连接期间由 `sendRequest` 持有，随后仅在调用并迭代返回的异步 generator 工厂时才申请租约并在 `finally` 中释放。

### TextCompletionService

```ts
TextCompletionService.createRequestData({ stream, prompt, ... }): object
TextCompletionService.sendRequest(data, extractData?, signal?, requestOptions?): Promise<...>
TextCompletionService.constructPrompt(prompt: ChatMessage[], instructPreset, instructSettings): string
TextCompletionService.processRequest(requestData, options, extractData?, signal?): Promise<...>
```

`ChatCompletionService` 的 text-completion 后端版本，具备相同的 `requestOptions.activity`、`processRequest` 的 `options.activity` 以及流式分段租约行为，`requestOptions` 不会进入请求体。`constructPrompt` 把消息数组格式化成单一的 instruct 格式字符串。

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

通过指定 id 的 Connection Manager profile 发起一次生成，与 UI 当前活动的 profile 无关。Connection Manager 扩展未启用时抛出 `'Connection Manager is not available'`。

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

::: tip generateTask vs Service 类
`generateTask` 一次调用涵盖 profile 解析 + 提示词组装 + WI 激活 + 家族分发。只有当你需要显式控制消息构建（例如裸 text-completion 字符串）或想完全绕开提示词结构 / WI 时才用 Service 类。
:::

## 响应辅助函数

### extractMessageFromData

```ts
extractMessageFromData(data: object | string): string
```

从后端响应对象中提取助手文本。处理不同后端（OpenAI、Anthropic、Cohere、KoboldAI、NovelAI 等）返回的多种结构。传入字符串时原样返回。

在使用 `sendGenerationRequest` 或未预先提取的 service 类输出时使用。

### getChatCompletionModel

```ts
getChatCompletionModel(): string
```

返回当前为 chat completion 选中的模型标识（例如 `'claude-opus-4-7'`、`'gpt-4o'`）。从当前活动 connection profile 的设置读取。
