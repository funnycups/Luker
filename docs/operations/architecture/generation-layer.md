# Unified Generation Layer

::: tip One Backend Pipeline Across All LLM Providers
The Unified Generation Layer consolidates request forwarding, SSE stream parsing, token accounting, error normalization, and persistence acknowledgment into a single backend path shared by every AI provider.
:::

## Problem Background

Maintaining separate request pipelines per provider (OpenAI, Anthropic, Google, Kobold, and others) fragments streaming parsing, retry behavior, error response structures, and token accounting across files.

## Solution

Luker routes frontend AI generation requests through `/api/backends/luker-generation`. The endpoint forwards each request to the active upstream provider while running shared stream parsing, token metering, generation acknowledgment, and persistence in one pipeline.

### Multi-Backend Unified Wrapping

The Unified Generation Layer handles requests across:

- **OpenAI** and OpenAI-compatible APIs
- **Anthropic** (Claude)
- **Google** (Gemini / Vertex AI)
- **Kobold** and **TabbyAPI**
- Additional Chat Completion compatible backends

Individual backend routes remain available and integrate with the Request Inspector directly, while the Unified Generation Layer supplies the full streaming and acknowledgment pipeline.

### Shared Token Metering

The Unified Generation Layer reports request outcomes to the [Request Inspector](/operations/diagnostics/request-inspector):

1. Calls `completeInspectionFromStream` after streaming finishes to record usage from stream events.
2. Calls `failInspection` on request failure to record error details.
3. Calls `abortInspection` when a generation is cancelled.

The backend endpoint invokes `startInspection` when accepting the request so every provider feeds consistent usage telemetry.

### Unified Streaming Processing

Shared SSE stream handling across providers covers:

- Provider-specific SSE event parsing.
- Token usage extraction from streaming events.
- Consistent stream abort and recovery handling.
- Offset resumption paired with the [WebSocket Proxy](/operations/architecture/ws-proxy).

### Unified Error Handling

Upstream provider errors are normalized into a consistent response structure for the frontend.

## Architecture Relationship

```d2
direction: down

FE: "Frontend initiates AI generation request"
EP: "Per-backend endpoint files\nchat-completions.js / kobold.js / ..." {
  shape: diamond
}
UL: "Unified Generation Layer\n/api/backends/luker-generation" {
  style.fill: "#e1f5ff"
}
INSP: "Request Inspector\nToken metering" {
  style.fill: "#fff3e0"
}
SSE: "SSE stream parsing\nUnified stream handling"
ERR: "Error normalization"
UPSTREAM: "Upstream AI service\nOpenAI / Anthropic / Google / Kobold ..."

FE -> EP
EP -> INSP: "startInspection"
EP -> UL
UL -> SSE
UL -> INSP
UL -> ERR
UL -> UPSTREAM
UPSTREAM -> SSE: "streaming response" {style.stroke-dash: 3}
SSE -> INSP: "completeInspectionFromStream"
ERR -> INSP: "failInspection"
```

::: info Automatic Backend Routing
The Unified Generation Layer runs automatically inside the Luker server and requires no user configuration.
:::

## Relationship with Other Modules

- **[Request Inspector](/operations/diagnostics/request-inspector)** — receives lifecycle updates and token usage from the Unified Generation Layer.
- **[Auth & Quota](/getting-started/deployment/auth-and-quota)** — storage quota middleware runs ahead of generation to reject over-quota accounts.
- **Chat Persistence** — triggers `acknowledge-generation` once generation finishes to bind persisted replies to chat records.
