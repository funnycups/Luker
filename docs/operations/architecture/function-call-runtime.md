# Function Call Runtime

::: tip Unified Tool Calling for Native and Text-Only Models
Luker provides one function-calling runtime that routes structured tool calls through native provider schemas when available and falls back to prompt-guided plain-text parsing for models lacking native tool support.
:::

## Unified Function Calling Framework

The runtime unifies tool registration, invocation, streaming assembly, and result injection across providers:

- **Model-agnostic** — a single tool definition runs across different LLM providers without rewriting schemas.
- **Protocol-transparent** — extensions register tools once and work under both native and plain-text protocols.
- **Streaming-compatible** — scattered streaming tool-call deltas assemble into complete invocations before execution.

```d2
direction: down

REG: "Register tool · Unified schema"
DECIDE: "Model supports native tool call?" {
  shape: diamond
}

NATIVE: "Native mode" {
  style.fill: "#e8f5e9"
  N_SCHEMA: "Convert to model-required schema"
  N_REQ: "Attach `tools` field to request"
  N_RESP: "Model returns structured tool_calls"
  N_PARSE: "Parse and execute tools"
  N_SCHEMA -> N_REQ -> N_RESP -> N_PARSE
}

TEXT: "Plain-text mode" {
  style.fill: "#fff3e0"
  T_PROTO: "Inject tool protocol into System Prompt"
  T_RESP: "Model returns plain text"
  T_EXTRACT: "Regex-extract tool-call markers"
  T_EXEC: "Parse and execute tools"
  T_PROTO -> T_RESP -> T_EXTRACT -> T_EXEC
}

INJECT: "Inject result into context · Continue generation"

REG -> DECIDE
DECIDE -> NATIVE.N_SCHEMA: "yes"
DECIDE -> TEXT.T_PROTO: "no"
NATIVE.N_PARSE -> INJECT
TEXT.T_EXEC -> INJECT
```

## Native Mode

When the connected model supports native Function Calling (such as OpenAI, Claude, or Gemini), the runtime:

1. Converts registered tools to the provider's native schema format.
2. Attaches tool definitions to the outbound request.
3. Parses structured tool calls returned by the model.
4. Executes the requested tool functions.
5. Injects tool results back into context and continues generation.

## Plain-Text Mode

For models lacking native Function Calling, the runtime injects tool protocol instructions into the system prompt and parses tool-call markers from plain-text replies:

1. Injects available tool descriptions and parameter schemas into the system prompt.
2. Receives model replies containing text-protocol tool-call markers.
3. Extracts and parses the tool-call blocks from the text response.
4. Executes the tools and injects results into context.
5. Continues generation with the tool results.

::: tip Plain-Text Mode Use Cases
Plain-text mode enables tool calling on local open-source models and custom endpoints that strip or omit native tool-calling parameters. Configure retries and toggles under **API Connections → Connection Profile → Chat → Advanced**.
:::

## Multi-Tool Call Support

When a model requests multiple tools in one response, the runtime executes all requested calls, collects their outputs, injects the combined results into context, and resumes generation.

## Streaming Tool Call Normalization

During streaming responses, tool-call arguments often arrive across multiple chunks. The runtime buffers and reassembles partial fragments into complete tool calls so downstream handlers receive identical structures for streaming and non-streaming requests.

## Configurable Error Handling

When a tool fails, the runtime injects a structured error payload containing the tool name and failure reason into context, allowing the model to retry with corrected arguments, call an alternate tool, or reply directly.

## Independent Toggle in Connection Profiles

Function calling and plain-text protocol options belong to each **Connection Profile** rather than chat presets:

- Enable full tool calling on primary reasoning connections.
- Disable tool calling on lightweight or backup profiles to reduce token usage.
- Adjust plain-text retry settings per profile while switching presets freely via [Preset Decoupling](/operations/architecture/preset-decoupling).

## Built-in and Extension Tools

The Search Tools extension registers global web search (DuckDuckGo, SearXNG, Brave Search, Tavily, Exa, Serper, SerpApi, Z.AI, and DeepSeek) and webpage fetch tools. Workbench AI Assistant, Orchestrator, and CardApp Studio invoke isolated per-feature toolsets outside the global registry.

::: info Extension Tools
Third-party extensions register custom tools via `context.registerFunctionTool()`, adapting automatically to both native and plain-text modes. See [Extension API — Tool Registration](/development/extension-api/generation#tool-registration).
:::

## Under the Hood

Core modules powering the runtime:

| Module | File | Responsibility |
| --- | --- | --- |
| **ToolManager** | `tool-calling.js` | Global tool registry, schema conversion, streaming fragment reassembly, tool execution orchestration, and result injection |
| **Function Call Runtime** | `function-call-runtime.js` | Plain-text protocol injection (`buildPlainTextToolProtocolMessage`), text-response call extraction (`extractAllFunctionCallsFromText` / `extractToolCallsFromTextResponse`), and prompt addendum merging (`mergeUserAddendumIntoPromptMessages` / `mergeSystemAddendumIntoPromptMessages`) |
| **Request Engine** | `openai.js` (`sendOpenAIRequest`) | Preset resolution, connection override, and upstream API dispatch |

In **native mode**, `ToolManager` converts registered tools to the provider schema, `sendOpenAIRequest` attaches them, and `ToolManager` parses, executes, and injects returned tool calls. In **plain-text mode**, `function-call-runtime.js` injects protocol instructions and parses text-formatted calls before handing them to `ToolManager`.

Extensions issuing custom tool-enabled LLM calls invoke `sendOpenAIRequest` directly with `tools` and `toolChoice`; see [Extension API — Sending LLM Requests](/development/extension-api/generation#sending-llm-requests).

## Related Pages

- [Improvements Overview](/operations/architecture/overview)
- [Preset Decoupling](/operations/architecture/preset-decoupling)
- [Extension API](/development/extension-api/)
