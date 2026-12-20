# Generation

APIs for sending LLM requests, registering tools into the global tool registry, and resolving connection configuration.

## Sending LLM Requests

The recommended API is `context.generateTask` — a one-stop function that handles profile resolution, world-info activation, prompt assembly, dispatch, and response normalization in a single call. Built-in extensions (search-tools, completion-preset-assistant, character-editor-assistant, memory-graph, orchestrator) all route through it. Third-party extensions should use it too instead of stitching together `sendOpenAIRequest` + `buildPresetAwarePromptMessages` + `connectionProfiles.resolve` themselves.

::: info Why one API
Manual stitching means every extension reimplements profile resolution, world-info activation, family dispatch (openai vs kobold/novel/textgen), and response parsing. `generateTask` consolidates all of that and returns a normalized result shape regardless of the underlying API family.
:::

### Quick Start

For a plain text request that respects the active prompt preset, character card, and chat world info:

```js
const context = Luker.getContext();

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: 'You are a translation assistant.' },
        { role: 'user', content: 'Translate this text into French: hello world.' },
    ],
    worldInfoSource: 'chat',  // activate WI from current chat history
    abortSignal: controller.signal,
});

console.log(result.assistantText);
```

### Option Reference

```ts
context.generateTask({
    taskMessages: Array<{role, content, ...}>,   // required: system / user / assistant / tool turns
    includeCharacterCard?: boolean = true,        // include character card in the prompt structure
    worldInfoSource?: 'none' | 'task' | 'chat' | 'custom' = 'none',
    customWorldInfoMessages?: Array | null = null, // required when worldInfoSource is 'custom'
    runtimeWorldInfo?: object | null = null,      // pre-resolved snapshot; short-circuits resolution
    forceWorldInfoResimulate?: boolean = false,
    worldInfoType?: string = 'quiet',
    postActivationHook?: (snapshot: object) => object | null, // transform activated World Info before injection
    apiPresetName?: string = '',                  // connection profile name (e.g. 'claude')
    llmPresetName?: string = '',                  // chat completion preset name (e.g. 'low-temp')
    tools?: Array | null = null,                  // OpenAI-style tool definitions
    toolChoice?: 'auto' | 'required' | 'none' | object = 'auto',
    jsonSchema?: object | null = null,            // for structured-output mode (mutually exclusive with tools)
    functionCallMode?: 'auto' | 'native' | 'prompt_xml' = 'auto',
    functionCallOptions?: object | null = null,   // e.g. { protocolStyle, requiredFunctionName }
    abortSignal?: AbortSignal | null = null,
    substituteMacros?: boolean = true,            // resolve {{...}} in taskMessages.content; opt out for authoring flows
    activity?: boolean | object = true,           // ambient global activity lease; pass false to opt out or an object to override
}): Promise<{
    assistantText: string,
    toolCalls: Array<{ name, args, raw }>,
    jsonData: any,                  // populated when jsonSchema mode succeeds
    reasoning: string | null,
    finishReason: string | null,
    usage: object | null,
    raw: any,                       // sender-specific raw response (for advanced inspection)
}>
```

`assistantText` is post-processed before `generateTask` resolves: rules with `pluginLanes: ['reply']` rewrite the returned text in place after normalization. See [Regex Rule Scope](/features/regex-scope).

### `worldInfoSource` modes

| Value | Meaning |
|-------|---------|
| `'none'` (default) | Skip world-info activation. Use this when you've already pre-resolved `runtimeWorldInfo`, or your task doesn't need WI at all. |
| `'task'` | Activate WI based on `taskMessages`. Use when the task itself drives WI matching. |
| `'chat'` | Activate WI based on the current chat history (uses `fallbackToCurrentChat: true` internally). |
| `'custom'` | Activate WI based on `customWorldInfoMessages` you supply explicitly. |

If you already have a resolved WI snapshot (e.g., cached across retries), pass `runtimeWorldInfo` directly with `worldInfoSource: 'none'` to skip re-resolution.

`postActivationHook` runs after World Info activation and before prompt assembly. It receives the normalized snapshot (`worldInfoBeforeEntries`, `worldInfoAfterEntries`, `worldInfoDepth`, and related fields) and returns the version to inject. The hook is skipped when `runtimeWorldInfo` short-circuits resolution.

### Macro Substitution

When `substituteMacros` is `true` (the default), `generateTask` runs `substituteParams` over each task message's string `content` before assembly. This lets plugin requests resolve the same <span v-pre>`{{...}}`</span> macros the main chat path resolves — Luker built-ins (<span v-pre>`{{user}}`</span>, <span v-pre>`{{char}}`</span>, <span v-pre>`{{persona}}`</span>, <span v-pre>`{{datetime}}`</span>, <span v-pre>`{{random:a,b}}`</span>, ...) and any extension-registered macros that flow through the same engine (e.g. MagVarUpdate's <span v-pre>`{{getvar::}}`</span> family).

Side-effect macros (<span v-pre>`{{setvar::}}`</span>, <span v-pre>`{{addvar::}}`</span>, <span v-pre>`{{incvar::}}`</span>, <span v-pre>`{{decvar::}}`</span>, <span v-pre>`{{deletevar::}}`</span>) are stripped via `skipSideEffects: true`. Without this, every plugin request would re-fire those mutations and corrupt `chat_metadata.variables` on each dispatch.

#### When to opt out

Set `substituteMacros: false` for **authoring flows** where the AI's job is to read or edit text containing literal <span v-pre>`{{...}}`</span> placeholders that must remain unrendered. If <span v-pre>`{{user}}`</span> is replaced before the model sees it, the model can't reason about, diff, or edit the source template.

Concrete examples already in this codebase:

- Character card editor — AI is editing card fields that include <span v-pre>`{{user}}`</span> / <span v-pre>`{{char}}`</span> placeholders.
- Lorebook diff analysis — the diff payload contains lorebook entries whose <span v-pre>`{{...}}`</span> placeholders are part of the comparison.
- Preset editor — AI is editing prompt-preset bodies that ship <span v-pre>`{{...}}`</span> macros for end-user rendering.
- CardApp Studio AI — conversations may quote source-text fragments that the assistant is asked to modify.

Rule of thumb:

- AI is **producing** content that will be shown to the end user → leave `substituteMacros: true`.
- AI is **reading or editing** source text that contains <span v-pre>`{{...}}`</span> placeholders → set `substituteMacros: false`.

### Tool Calls

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: 'Use tool calls only.' },
        { role: 'user', content: 'Search the web for: claude opus 4 release notes.' },
    ],
    worldInfoSource: 'none',
    tools: [{
        type: 'function',
        function: {
            name: 'search_web',
            description: 'Search the web for information.',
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
    console.log(call.name, call.args);  // args is already parsed (object)
}
```

`result.toolCalls` is always an array of `{ name, args, raw }`. `args` is the parsed arguments object — you don't need to `JSON.parse` it. `raw` is the original tool-call object from the sender (useful when you need the original `id`).

#### Forced single function

When you want the model to invoke exactly one specific function:

```js
toolChoice: { type: 'function', function: { name: 'my_fn' } },
functionCallOptions: { requiredFunctionName: 'my_fn' },
```

#### Function call mode

| Mode | When to pick it |
|------|-----------------|
| `'auto'` (default) | Follow the resolved connection profile's plain-text function calling setting (honoring `apiPresetName` when provided, otherwise the active connection; `'prompt_xml'` when enabled, otherwise `'native'`). |
| `'native'` | Force native tool-calling (e.g., OpenAI tools / Anthropic tool_use). |
| `'prompt_xml'` | Force plain-text XML tool calling by embedding tool definitions in the system prompt — useful for models without native tool calling. |

### Structured Output (JSON Schema)

For non-tool structured output:

```js
const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: 'Return user demographics as JSON.' },
        { role: 'user', content: 'Alice, 32, software engineer.' },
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

`tools` and `jsonSchema` are mutually exclusive — pass one or the other, never both.

### Errors

All failures throw `GenerateTaskError`, exposed at `context.GenerateTaskError`:

```js
try {
    await context.generateTask({ ... });
} catch (error) {
    if (error instanceof context.GenerateTaskError) {
        console.warn('generateTask failed:', error.code, error.message);
        if (error.code === 'rate_limit') {
            // back off and retry
        }
    }
    throw error;
}
```

| `code` | Meaning |
|--------|---------|
| `aborted` | Request was aborted via `abortSignal`. |
| `network` | Network-level failure (DNS, ECONNREFUSED, etc.). |
| `auth_missing` | Authentication error (401, missing API key). |
| `rate_limit` | Rate limited (429). |
| `invalid_input` | The options object is malformed (e.g., `tools` and `jsonSchema` both set, `worldInfoSource:'custom'` without `customWorldInfoMessages`). |
| `unsupported_api` | The resolved request API isn't supported by the runtime. |
| `capability_conflict` | Non-retryable provider or model capability conflict (e.g., an unsupported feature combination for the resolved model, or a `nonRetryable` sender error); sets `error.nonRetryable = true` and preserves `error.status` when present. |
| `stream_unavailable` | The resolved request API does not support streaming through `generateTaskStream` (kobold / koboldhorde / novel / textgenerationwebui). |
| `tool_call_parse` | Model returned a tool call whose `arguments` failed `JSON.parse`. |
| `json_schema_violation` | `jsonSchema` mode failed validation. |
| `no_response` | Sender returned no usable content. |
| `unknown` | Catch-all for unclassified failures. |

`error.cause` carries the original underlying error when available; `error.details` carries diagnostic context (e.g., the rejected `rawArgs` for `tool_call_parse`).

### End-to-End Example

A search agent that respects the user-selected connection profile, runs tool calls until the model finalizes, and aborts cleanly:

```js
const context = Luker.getContext();
const settings = extension_settings.my_search_agent;

const result = await context.generateTask({
    taskMessages: [
        { role: 'system', content: 'You are a search agent. Use search_web only.' },
        { role: 'user', content: userQuery },
    ],
    worldInfoSource: 'chat',          // activate WI from current chat
    apiPresetName: settings.connectionProfileName,  // user-selected, e.g. 'claude'
    llmPresetName: settings.presetName,             // user-selected, e.g. 'low-temp'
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

### Transport

`generateTask` picks the wire-level transport (SSE vs one-shot POST) from the resolved preset's `stream_openai` flag:

- `stream_openai: true` on the named `llmPresetName` (or the currently selected chat-completion preset when `llmPresetName` is empty) → SSE transport. Useful on slow upstreams where the HTTP connection would otherwise time out. Frames are accumulated server-side into the same terminal shape; the caller still sees `Promise<terminal>`.
- `stream_openai: false` → one-shot POST. The whole response arrives in a single body.

The return shape is identical either way. Callers do **not** flip a transport flag — the user's preset choice is the source of truth. Non-OpenAI request APIs (kobold / koboldhorde / novel / textgenerationwebui) always use one-shot POST.

When you want to **render tokens as they arrive**, that is a separate concern from transport — use `generateTaskStream` (next section).

### Streaming

`generateTask` returns a terminal result regardless of transport. For interactive flows that need to render tokens as the model produces them, use `context.generateTaskStream` — it returns a split-stream pair: an `AsyncIterable` of delta chunks plus a `Promise` of the same normalized terminal result `generateTask` returns. The OpenAI-family streaming sender is always used; the preset's `stream_openai` flag is not consulted because consuming chunks is the caller's expressed intent.

```js
const { stream, result } = context.generateTaskStream({
    taskMessages: [
        { role: 'system', content: 'You are a translator.' },
        { role: 'user', content: 'Translate this text into French: hello world.' },
    ],
    apiPresetName: settings.connectionProfileName,
    abortSignal: controller.signal,
});

// Optional: consume incremental chunks
for await (const chunk of stream) {
    if (chunk.type === 'text')      ui.appendAnswer(chunk.delta);
    if (chunk.type === 'reasoning') ui.appendThinking(chunk.delta);
}

// Terminal result — same shape as generateTask returns
const final = await result;
console.log(final.assistantText, final.toolCalls);
```

#### Chunk types

```ts
type StreamChunk =
    | { type: 'text';      delta: string }
    | { type: 'reasoning'; delta: string };
```

- `text` — assistant text increment. Concatenating every `text.delta` in arrival order equals `final.assistantText`.
- `reasoning` — extended-thinking increment (Claude thinking blocks, OpenAI o-series reasoning, Gemini thought summaries). Concatenating every `reasoning.delta` equals `final.reasoning`.

Treat `type` as an open discriminator. Use `switch (chunk.type)` with a `default` branch that silently ignores unknown types so future additions (e.g. `citation_added`) are non-breaking.

#### Compatibility matrix

| Mode | Streaming behavior |
|------|--------------------|
| Plain text | Fully supported. Text and reasoning deltas arrive on `stream`; terminal `result` carries the same content in normalized form. |
| `tools` | Supported. `stream` typically yields nothing when the model emits tool calls directly; terminal `result.toolCalls` carries the parsed structure. |
| `jsonSchema` | Supported. `stream` yields the JSON content as text deltas (partial JSON, not parseable mid-stream); terminal `result.jsonData` carries the parsed object. Use this mode when you only need the final structured value and want streaming transport to keep the HTTP connection alive on long generations. |
| `requestApi !== 'openai'` | Throws `GenerateTaskError({ code: 'stream_unavailable' })`. |

#### Cancellation and error propagation

`abortSignal` cancels the request. When the signal triggers, **the same `GenerateTaskError({ code: 'aborted' })` instance** rejects both `stream` (terminating any in-flight `for await`) and `result`. The same instance-sharing guarantee holds for network, auth, and other runtime errors — catching on either side is sufficient.

Breaking out of `for await (const chunk of stream)` does **not** cancel the underlying HTTP request; it only stops local consumption. To halt the upstream model call, trigger `abortSignal`.

#### Not consuming the stream

`await result` works on its own. Increments arriving before any consumer attaches are dropped (not buffered for late delivery); the internal accumulator still builds the complete terminal `result`. Use this when you want the response shape without per-token rendering.

### resolveTaskAi

Resolves the effective connection profile (`apiPresetName`) and prompt preset (`llmPresetName`) for a plugin LLM task, following Luker's standard fallback hierarchy without reading `extensionSettings.connectionManager` directly.

```ts
context.resolveTaskAi(options?: {
    role?: 'auxiliary' | 'main';     // default: 'auxiliary'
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

- **`role: 'auxiliary'` (default)** — for background tasks (memory extraction, search, AI iteration, etc.):
  - Connection resolves in order: `ownConnection` → `pluginConnection` → `fallbackConnection` → global background auxiliary model (`connectionManager.auxiliaryProfile`) → current main chat connection (`''`, `connectionSource: 'main'`).
  - Preset resolves in order: `ownPreset` → `pluginPreset` → `fallbackPreset` → global background preset override (`connectionManager.auxiliaryPreset`) → built-in clean template (`defaultBuiltin` or `plugin-only`), preventing background tasks from accidentally inheriting the user's main RP preset.
- **`role: 'main'`** — for primary writing/director tasks:
  - Connection resolves in order: `ownConnection` → `pluginConnection` → current main chat connection (never inherits the global background auxiliary model).
  - Preset resolves in order: `ownPreset` → `pluginPreset` → `defaultBuiltin` (if supplied) or current main chat preset (`''`).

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

### Background Activity Guard

Both `generateTask` and `generateTaskStream` accept `activity` (default `true`):

- **`true` (default)** — acquires an ambient global activity lease (`source: 'core:generate-task'`, `scope: 'global'`, `ambient: true`, `guardUnload: true`, `keepAlive: true`) so `beforeunload` warnings and mobile background keep-alive protect the request without prompting on in-app chat switches.
- **`false`** — opts out of creating an automatic lease for this call.
- **Plain object** — merges over the default lease options (`source`, `label`, `scope`, `guardUnload`, `guardChatSwitch`, `keepAlive`, `ambient`, `onCancel`). Passing `scope: 'chat'` also enables in-app chat-switch confirmation.

For `generateTaskStream`, the lease remains held from invocation until the terminal `result` promise settles. See [Plugin Integration → Background Activity Guard](/development/extension-api/plugin-integration#background-activity-guard).

## Message Takeover

For flows that want to produce the assistant message directly instead of guiding the main LLM, see **[Message Takeover](./message-takeover.md)**. That API lets a plugin own message production end to end while the main LLM call is skipped.

## Migration Cookbook

If your extension was previously calling `sendOpenAIRequest` directly, here's how to translate.

### Mapping

| Old | New |
|-----|-----|
| `import { sendOpenAIRequest } from '../../openai.js'` | use `context.generateTask` (no import needed) |
| `import { resolveChatCompletionRequestProfile } from '../connection-manager/profile-resolver.js'` | drop — pass `apiPresetName` to `generateTask` |
| `import { extractAllFunctionCalls, getResponseMessageContent } from '../function-call-runtime.js'` | drop — read `result.toolCalls` and `result.assistantText` |
| `context.buildPresetAwarePromptMessages({ messages, envelopeOptions, runtimeWorldInfo })` | drop — `generateTask` assembles internally |
| `responseData = await sendOpenAIRequest('quiet', msgs, signal, { llmPresetName, apiSettingsOverride, tools, toolChoice, requestScope: 'extension_internal', functionCallOptions })` | `result = await context.generateTask({ taskMessages, llmPresetName, apiPresetName, tools, toolChoice, functionCallOptions, abortSignal })` |
| `calls = extractAllFunctionCalls(responseData, allowedNames)` | `calls = result.toolCalls.filter(c => allowedNames.has(c.name))` |
| `assistantText = getResponseMessageContent(responseData)` | `assistantText = result.assistantText` |

### Before / After

**Before** (manual stitching):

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

**After** (`generateTask`):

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

### Caveats

- `generateTask` always sets `requestScope: 'extension_internal'` internally — you no longer need to pass it.
- `replaceTools: true` is implied when you pass `tools`. There's no separate flag.
- The old `apiSettingsOverride` path is gone from the recommended API. If you still need raw override (advanced), use `connectionProfiles.resolve` and the low-level dispatcher (see [Low-Level Reference](#low-level-reference)).

## Tool Registration

Plugins can register tools into the global tool registry via `getContext()`. Registered tools appear in the main chat's tool calling flow — the model can invoke them during normal conversation.

```js
const context = Luker.getContext();

context.registerFunctionTool({
    name: 'my_plugin_tool',
    displayName: 'My Tool',
    description: 'Does something useful',
    parameters: {
        type: 'object',
        properties: {
            input: { type: 'string', description: 'Input text' },
        },
        required: ['input'],
    },
    action: async (args) => {
        return `Result for: ${args.input}`;
    },
    formatMessage: (args) => {
        return `Used my tool with input: ${args.input}`;
    },
    shouldRegister: async () => {
        return true;
    },
    stealth: false,
});
```

To remove a registered tool:

```js
context.unregisterFunctionTool('my_plugin_tool');
```

Utility methods:

| Method | Description |
|--------|------------|
| `context.registerFunctionTool(tool)` | Register a tool to the global registry |
| `context.unregisterFunctionTool(name)` | Remove a tool from the global registry |
| `context.toolResult(parts)` | Build a tool result that carries text and image content parts |
| `context.isToolCallingSupported()` | Check if the current API/model supports tool calling |
| `context.canPerformToolCalls(type)` | Check if tool calls can be performed for a given request type |

::: warning Global vs Per-Request Tools
`registerFunctionTool` adds tools to the **global registry** — they are available in the main chat for the model to call. The `tools` parameter in `generateTask` provides tools for **that specific request only** and does not affect the global registry.
:::

### Tool Results with Images

A tool `action` can return an image alongside text by passing an array of content parts to `context.toolResult`:

```js
action: async (args) => {
    const dataUrl = await captureScreenshot(args);
    const [header, data] = dataUrl.split(',');
    const mimeType = header.slice(5, header.indexOf(';'));
    return context.toolResult([
        { type: 'text', text: 'Screenshot captured.' },
        { type: 'image', data, mimeType },
    ]);
},
```

Text parts use `{ type: 'text', text }`. Image parts use `{ type: 'image', data, mimeType }`, where `data` is base64 and `mimeType` is an `image/*` media type. `data` and `mimeType` are both required.

Returning a string or any other JSON value keeps the existing behavior. `toolResult` is only needed when the model should receive image content.

Provider adapters translate the parts into the request format: Claude and Gemini carry them inside the tool result, OpenAI Responses carries them on the tool output, OpenAI Chat Completions-compatible providers receive the images in a user message immediately after the tool result, and plain-text tool calling attaches the images on the formatted user message. The same tool works across these providers without provider-specific code.

## Low-Level Reference

These primitives back `generateTask`. Use them directly only when `generateTask` doesn't fit — for example, when you need custom retry logic that mutates the request between attempts, or integration with a non-standard pipeline.

### Connection Profile Resolution

A connection profile is a bundle of **connection configuration** (API kind, model, secret, proxy, etc.) managed by Luker's Connection Manager. It's a **separate concept** from chat completion presets — profiles describe "where to connect", presets describe "how to generate". They compose freely.

When a plugin needs to let the user pick a connection profile (e.g., a "which API config to use" dropdown), use `context.connectionProfiles.list()` to populate the UI:

```js
context.connectionProfiles.list(): ConnectionProfile[]
```

::: info `connectionProfiles.resolve` is deprecated for direct extension use
With `generateTask`, you pass the profile *name* (`apiPresetName`) and resolution happens internally. The `resolve(...)` method is kept for backwards compatibility but is no longer recommended for new code.
:::

### sendOpenAIRequest

Direct LLM dispatcher. `generateTask` calls this internally for OpenAI-family requests after handling prompt assembly, world-info activation, and profile resolution.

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

The first argument `'quiet'` means this is a background request that won't appear in the chat UI.

| Parameter | Purpose |
|-----------|---------|
| `llmPresetName` | Load a chat completion preset to override **generation parameters** (temperature, top_p, frequency_penalty, max_tokens, etc.). Accepts a user preset name, a built-in ref (`context.presets.builtins.REFS.*`), or `context.presets.builtins.CURRENT_PRESET_SENTINEL`. Does not affect connection fields. |
| `llmPresetOverride` | Inline chat completion preset body object applied read-only for this request. Takes precedence over `llmPresetName`; connection fields are ignored. |
| `apiPresetName` | Connection profile name. Resolved internally. If both this and `apiSettingsOverride` are provided, the explicit override wins. |
| `apiSettingsOverride` | Directly override connection settings with an object (typically from `connectionProfiles.resolve`). Takes precedence over `apiPresetName`. |
| `requestScope` | Set to `'extension_internal'` to skip main chat CHAT_COMPLETION hooks. |

### buildPresetAwarePromptMessages

Prompt assembly only — no dispatch. Useful when you need to **inspect** the assembled prompt without sending it (e.g., a "show me what would be sent" preview tool).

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

It arranges your messages according to the active prompt preset's `prompt_order`, optionally injecting the character card and world info entries. See [Presets & Prompts](/development/extension-api/presets-and-prompts) for assembly details.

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

Sends a literal `prompt` to the active backend without involving chat history, world info, character card, or extension prompts. Returns the post-processed response text. Use this for utility calls — titling, classification, rewrites — where you want full control over the input. Defaults `activity` to `true` (an ambient global lease with `source: 'core:generate-raw'`); pass `false` to opt out or a lease options object to override.

### generateRawData

Same parameters as `generateRaw` (including `activity`) but returns the raw API response object instead of a post-processed string. Use when you need fields like `reasoning` that `generateRaw` collapses away.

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

Runs a "quiet" generation that reuses the live chat context (history, persona, world info, etc.) but injects `quietPrompt` as a final user instruction. Result is returned silently unless `quietToLoud` is set.

| Parameter | Description |
|------|------|
| `quietPrompt` | The user-side instruction injected as the final user message |
| `quietToLoud` | If `true`, the result is shown in the chat instead of returned silently |
| `skipWIAN` | Skip world info / author's note injection |
| `quietImage` | Image data URL for multimodal calls |
| `quietName` | Sender name (defaults to `'System:'`) |
| `responseLength` | Override max tokens for this call only |
| `forceChId` | In group chats, bind to a particular member's persona |
| `jsonSchema` | Structured-output schema; result becomes serialized JSON |
| `removeReasoning` | Strip reasoning block per current template |
| `trimToSentence` | Clip to last full sentence |
| `llmPresetName` | Per-call read-only Chat Completion preset name or built-in ref applied to prompt assembly and dispatch without changing global settings |
| `llmPresetOverride` | Per-call inline Chat Completion preset body applied read-only without changing global settings; takes precedence over `llmPresetName` |

`context.generate(type, options, dryRun)` accepts the same `llmPresetName` and `llmPresetOverride` fields on `options`, and `GENERATION_AFTER_COMMANDS` listeners can assign them on the `params` object for the current turn. Both paths leave global `oai_settings`, `#settings_preset_openai`, and preset-change events untouched.

### generateRaw vs generateQuietPrompt

| | `generateRaw` | `generateQuietPrompt` |
|------|------|------|
| Chat context | Bypassed | Reused |
| World info | Off | Applied (unless `skipWIAN`) |
| Character card | Off | Applied |
| Use for | Independent utility (title, classify) | Sidebar / silent in-character generation |

### sendStreamingRequest

```ts
sendStreamingRequest(type: string, data: object, options?: object): AsyncGenerator
```

Streaming counterpart to `sendOpenAIRequest`. Throws if the abort signal is already aborted. Fires `event_types.GENERATION_BEFORE_API_REQUEST` with `stream: true` so plugins can mutate the request before send. Returns an async generator.

### sendGenerationRequest

```ts
sendGenerationRequest(type: string, data: object, options?: object): Promise<object>
```

Non-streaming low-level dispatcher. Routes by `mainApi` to the appropriate sender (`sendOpenAIRequest`, `generateHorde`, or text-completion backends). Most plugins should not need this — `generateTask` covers the common cases.

### stopGeneration

```ts
stopGeneration(): boolean
```

Cancels in-flight generations. Aborts the active controller, dismisses progress notifications, and returns whether anything was actually stopped.

### streamingProcessor

```ts
context.streamingProcessor: StreamingProcessor | null
```

Live handle to the in-progress streaming generation. `null` when no stream is active. Read it to detect or inspect ongoing streams; do not mutate it directly.

## Service Classes

Class-as-namespace helpers expose request lifecycles without going through `Generate`. Use them when you need direct control over a chat-completion or text-completion backend (e.g., custom retry logic, custom token accounting).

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

Wraps the `/api/backends/chat-completions/generate` endpoint. `processRequest` adds named-preset application via `getPresetManager('openai')`.

Non-stream returns `{ content, reasoning }` (or raw JSON when `extractData: false`). Stream returns an async-generator factory yielding `{ text, swipes, state }`.

Both `sendRequest` (via the 4th `requestOptions` parameter, never serialized into the request body) and `processRequest` (via `options.activity`) default to an ambient global activity lease (`source: 'core:custom-request'`). Pass `false` to opt out or a lease options object to override. Streaming requests use a two-stage lease: the first stage guards opening the SSE connection inside `sendRequest`, and the second stage acquires a lease only when the returned generator factory is invoked and iterated and releases it in `finally`, so an un-invoked stream factory cannot leak a lease.

### TextCompletionService

```ts
TextCompletionService.createRequestData({ stream, prompt, ... }): object
TextCompletionService.sendRequest(data, extractData?, signal?, requestOptions?): Promise<...>
TextCompletionService.constructPrompt(prompt: ChatMessage[], instructPreset, instructSettings): string
TextCompletionService.processRequest(requestData, options, extractData?, signal?): Promise<...>
```

Mirror of `ChatCompletionService` for text-completion backends, with the same `requestOptions.activity` (4th argument to `sendRequest`, never serialized in the request body), `options.activity` on `processRequest`, and two-stage streaming lease semantics. `constructPrompt` formats a chat-message array into a single instruct-formatted string.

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

Sends a generation through a Connection Manager profile by id, regardless of which profile is currently active in the UI. Throws `'Connection Manager is not available'` when the Connection Manager extension is disabled.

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

::: tip generateTask vs Service classes
`generateTask` covers profile resolution + prompt assembly + WI activation + family dispatch in a single call. Use a Service class only when you need explicit control over message construction (e.g., raw text-completion strings) or you want to bypass prompt assembly/WI entirely.
:::

## Response Helpers

### extractMessageFromData

```ts
extractMessageFromData(data: object | string): string
```

Extracts the assistant text from a backend response object. Handles the multiple shapes returned by different backends (OpenAI, Anthropic, Cohere, KoboldAI, NovelAI, etc.). Returns the input unchanged when given a string.

Use this when working with `sendGenerationRequest` or service-class outputs that are not pre-extracted.

### getChatCompletionModel

```ts
getChatCompletionModel(): string
```

Returns the model identifier currently selected for chat completion (e.g., `'claude-opus-4-7'`, `'gpt-4o'`). Reads from the active connection profile's settings.
