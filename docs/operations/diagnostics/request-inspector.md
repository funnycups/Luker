# Request Inspector

::: tip Inspect Every AI Request and Token Cost
Track the real-time lifecycle, outbound payloads, responses, parse errors, and token usage of chat, image, embedding, and rerank requests, and abort stalled requests directly from the panel.
:::

## Opening and Inspecting Requests

1. Trigger a chat reply, image generation, or vector operation so a recent request exists in memory.
2. Click **User Settings** in the top bar and click **Inspector** in the header row. Active entries update live over SSE.
3. Narrow the list with **All**, **Chat**, **Image**, or **Embedding**, or type a source name, model ID, or prompt keyword into the search bar.
4. Click any row to open its detail view and inspect HTTP status, duration, **Prompt Tokens** / **Completion Tokens** / **Total Tokens**, full outbound messages, complete response output, and any **Raw Diagnostic Payload** or **Plain-Text Function Call** trace.
5. Click **Export JSON** in the detail view to save a copy for troubleshooting, redacting API keys and private text before sharing.

![Request Inspector detail view showing HTTP status, token breakdown, response content, and wire request messages](/images/diagnostics/01-request-inspector.png)

## Core Capabilities

### Request Lifecycle Tracking

Each AI generation request moves through the following states:

1. **Start** — records request metadata and begins tracking.
2. **Complete** — records final response content and token usage.
3. **Fail** — records protocol or upstream error details.
4. **Abort** — records cancellation triggered by the user.

```d2
direction: down

start: "" {
  shape: circle
  width: 20
  style.fill: "#222"
}
in_progress: "in_progress"
done: "completed"
failed: "failed"
aborted: "aborted"
end_: "" {
  shape: circle
  width: 20
  style.fill: "#222"
}

note: "Streaming responses extract usage from the final SSE event of the stream" {
  shape: text
  style.fill: "#fff8d4"
}

start -> in_progress: "records metadata"
in_progress -> done: "records token usage"
in_progress -> failed: "records error message"
in_progress -> aborted: "user cancels"
done -> end_
failed -> end_
aborted -> end_
in_progress -- note: {style.stroke-dash: 3}
```

### Token Usage Statistics

For each completed request, the inspector records token counts extracted from API responses and associates them with the active account:

- **Prompt Tokens** — tokens consumed by the outbound prompt.
- **Completion Tokens** — tokens consumed by the model output.
- **Total Tokens** — combined usage for the request.

For streaming (SSE) responses, the inspector extracts the `usage` field from the final SSE event so streaming generations report complete token counts.

### Image Generation Request Tracking

The inspector tracks image generation requests across all configured image generation backends.

### Embedding and Rerank Request Tracking

The inspector covers remote vector requests—including embedding, query, and rerank calls sent to providers such as OpenAI, Cohere, Jina, Ollama, vLLM, Voyage, and the KoboldCpp direct-embed bridge. Local in-process inference stays outside the ring buffer so records focus on upstream traffic.

### Aborting In-Flight Requests

In-progress rows in the request list display an **Abort** button in the **Status** column. Clicking **Abort** cancels the upstream request and stops client streaming, unlocks the send button, and skips automatic continuation, automatic swiping, and retries.

Chat, text, image, embedding, and rerank requests all support aborting.

### Strict Protocol Parse Errors

Responses are parsed against the wire protocol declared by the request. When a response violates that protocol, contains malformed JSON, or ends prematurely, the inspector marks the request as failed, displays the expected protocol, stage, location, and error message, and stores the original response inside a collapsible **Raw Diagnostic Payload** section.

### Plain-Text Function Call Inspection

Requests using plain-text function calling display a **Plain-Text Function Call** badge and parse status. Parsed calls show each function name and formatted argument JSON separately from tool execution results; failed parses display **Parse Failed** with the error detail. Both succeeded and failed call regions include **Show Call Raw Text** to toggle between parsed output and raw text while preserving preceding reasoning and reply sections in order. Format-correction retries create linked entries displaying attempt count, **Retry Of**, **Retry Attempts**, **Original Error**, and **Final Status**.

## Record Retention

Request records are held in memory at up to 200 records per user, evicting the oldest record when the per-user cap is reached.

Completed records remain available for two hours before removal. In-progress requests remain protected for up to six hours while active. Expiry sweeps run every five minutes, giving completed records a maximum lifetime of two hours and five minutes.

Because records store full request and response payloads—including inlined images before and after provider conversion—the inspector also enforces a global heap byte budget across all users. Once retained memory exceeds the budget, the oldest completed records are evicted first. In-progress records and any single record exceeding the entire budget are retained.

Tune retention parameters in **User Settings → Admin Panel → Server → Config → Raw YAML** (see [Raw YAML Editor](/getting-started/deployment/admin-panel#raw-yaml)) or in `config.yaml`:

```yaml
requestInspector:
  ttlMs: 7200000
  cleanupIntervalMs: 300000
  byteBudgetBytes: auto
```

- `ttlMs`: retention duration for completed records, in milliseconds.
- `cleanupIntervalMs`: interval between expiry sweeps, in milliseconds.
- `byteBudgetBytes`: soft cap on retained heap bytes across all users; use `auto` to scale from the process memory ceiling or set an explicit byte count. Oldest completed records evict first when exceeded.

## Relation to Storage Quotas

Token statistics recorded by the Request Inspector operate independently from file storage quotas configured in [Auth & Quota](/getting-started/deployment/auth-and-quota):

- **Request Inspector**: records per-request lifecycle, diagnostic payloads, and token consumption.
- **Storage Quota**: enforces file storage allocations and limits per account.

::: tip Automatic Startup
The Request Inspector starts automatically with the Luker server using the default retention settings above.
:::
