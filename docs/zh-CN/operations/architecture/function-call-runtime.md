# 函数调用运行时

::: tip 兼容原生与纯文本模型的统一工具调用
Luker 内置统一函数调用运行时，原生支持工具调用的模型走标准结构化协议，缺少原生能力的模型自动切换至提示词引导的纯文本解析协议，使所有扩展工具以一致方式运行。
:::

## 统一的函数调用框架

函数调用运行时统一管理工具注册、调用、流式重组与结果注入：

- **模型无关** —— 同一套工具定义跨不同 LLM 提供商直接复用。
- **协议透明** —— 上层扩展注册一次工具即可同时兼容原生模式与纯文本模式。
- **流式兼容** —— 流式响应中分散的工具调用片段在执行前自动重组为完整结构。

```d2
direction: down

REG: "注册工具 · 统一 schema 格式"
DECIDE: "模型原生支持 tool call?" {
  shape: diamond
}

NATIVE: "原生模式" {
  style.fill: "#e8f5e9"
  N_SCHEMA: "转换为模型要求的 schema"
  N_REQ: "请求中附加 tools 字段"
  N_RESP: "模型返回结构化 tool_calls"
  N_PARSE: "解析并执行工具"
  N_SCHEMA -> N_REQ -> N_RESP -> N_PARSE
}

TEXT: "纯文本模式" {
  style.fill: "#fff3e0"
  T_PROTO: "向 System Prompt 注入工具协议描述"
  T_RESP: "模型返回普通文本"
  T_EXTRACT: "正则提取工具调用标记"
  T_EXEC: "解析并执行工具"
  T_PROTO -> T_RESP -> T_EXTRACT -> T_EXEC
}

INJECT: "结果注入上下文 · 继续生成"

REG -> DECIDE
DECIDE -> NATIVE.N_SCHEMA: "是"
DECIDE -> TEXT.T_PROTO: "否"
NATIVE.N_PARSE -> INJECT
TEXT.T_EXEC -> INJECT
```

## 原生模式

当所连 OpenAI、Claude、Gemini 等模型支持原生 Function Calling 时，运行时按以下流程工作：

1. 将已注册工具转换为目标模型的原生 schema 格式。
2. 在发出的请求中附带工具定义。
3. 解析模型返回的结构化工具调用。
4. 执行对应工具函数。
5. 将结果注入上下文并继续生成。

## 纯文本模式

对于不支持原生工具调用的模型，运行时在系统提示词中注入工具协议并从文本回复中解析调用标记：

1. 在系统提示词中描述可用工具与参数格式。
2. 接收模型按约定文本标记输出的工具调用。
3. 从文本响应中提取并解析工具调用块。
4. 执行工具并将结果注入上下文。
5. 基于工具结果继续生成后续回复。

::: tip 纯文本模式适用场景
纯文本模式适用于本地部署的开源模型及未透传原生工具调用字段的自定义接口，可在**API连接 → API连接配置 → 对话 → 高级**中单独配置开关与格式重试次数。
:::

## 多工具调用支持

当模型在单次响应中请求多个工具时，运行时执行全部调用、汇总返回结果并批量注入上下文以触发后续生成。

## 流式工具调用规范化

流式响应中的工具调用参数常分散在多个数据块内。运行时自动缓冲并重组分散片段，使上层逻辑在流式与非流式场景下收到一致的调用结构。

## 可配置的错误处理

工具执行失败时，运行时将包含工具名称与失败原因的结构化错误注入上下文，由模型决定修正参数重试、换用其他工具或直接基于现有信息回复。

## API 连接配置中的独立开关

函数调用开关与纯文本协议参数保存在各**API连接配置**中，与聊天补全预设分离：

- 主力连接启用完整函数调用。
- 备用或轻量连接关闭函数调用以节省 token。
- 按配置单独调整纯文本重试策略，并配合[预设解耦](/zh-CN/operations/architecture/preset-decoupling)独立切换预设。

## 内置与扩展工具

联网搜索插件注册全局网页搜索与网页读取工具，搜索引擎支持 DuckDuckGo、SearXNG、Brave Search、Tavily、Exa、Serper、SerpApi、Z.AI 与 DeepSeek；工作台 AI 问问、多 Agent 编排与 CardApp Studio 各自使用独立隔离的工具集合。

::: info 扩展注册工具
第三方扩展通过 `context.registerFunctionTool()` 注册自定义工具，自动适配原生模式与纯文本模式，详见[扩展 API —— 工具注册](/zh-CN/development/extension-api/generation#工具注册)。
:::

## 底层实现

函数调用系统由以下核心模块协作构成：

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| **ToolManager** | `tool-calling.js` | 全局工具注册表、schema 转换、流式工具调用片段重组、工具执行编排与结果注入 |
| **函数调用运行时** | `function-call-runtime.js` | 纯文本协议注入（`buildPlainTextToolProtocolMessage`）、文本响应调用提取（`extractAllFunctionCallsFromText` / `extractToolCallsFromTextResponse`）与提示词附加文本合并（`mergeUserAddendumIntoPromptMessages` / `mergeSystemAddendumIntoPromptMessages`） |
| **请求引擎** | `openai.js`（`sendOpenAIRequest`） | 预设解析、连接覆盖与上游 API 请求分发 |

在**原生模式**下，`ToolManager` 转换工具 schema，`sendOpenAIRequest` 附带至请求，随后由 `ToolManager` 解析、执行并注入结果；在**纯文本模式**下，由 `function-call-runtime.js` 完成协议注入与文本解析后再交由 `ToolManager` 执行。

扩展如需在独立上下文中发起带工具调用的 LLM 请求，可直接调用 `sendOpenAIRequest` 并传入 `tools` 与 `toolChoice`，详见[扩展 API —— 发送 LLM 请求](/zh-CN/development/extension-api/generation#发送-llm-请求)。

## 相关页面

- [改进总览](/zh-CN/operations/architecture/overview)
- [预设解耦](/zh-CN/operations/architecture/preset-decoupling)
- [扩展 API](/zh-CN/development/extension-api/)
