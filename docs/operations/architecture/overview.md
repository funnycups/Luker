# Improvements Overview

::: tip What Luker's Core Architecture Solves
Luker refactors SillyTavern's storage, sync, preset isolation, tool calling, streaming transport, and request pipeline to prevent data loss, eliminate cross-feature coupling, and keep long sessions responsive.
:::

Luker changes how data is saved, how presets isolate from API connections, how generation requests flow through the backend, and how extensions invoke tools. Configuration instructions live on each feature's dedicated guide.

## At a glance

| Area | Improvement | Problem it solves |
| --- | --- | --- |
| Architecture | [Preset decoupling](/operations/architecture/preset-decoupling) | Switching presets leaves active API connections intact |
| Architecture | [Incremental sync](/operations/architecture/incremental-sync) | Saves transmit only changed fields, cutting bandwidth and write conflicts |
| Architecture | [Backend real-time storage](/operations/architecture/backend-storage) | Server-side writes persist immediately, protecting against browser crashes |
| Feature | [Function-call runtime](/operations/architecture/function-call-runtime) | Native and plain-text models share one tool-calling runtime |
| Feature | [Card-bound presets and personas](/core/presets/card-bound) | Character cards carry recommended presets and dedicated personas |
| Feature | [Request inspector](/operations/diagnostics/request-inspector) | Inspect outbound payloads, responses, errors, and token usage per request |
| Feature | [Preset-associated World Info](/core/presets/world-info) | Switching a preset activates its linked world book automatically |
| Feature | [Impersonate](/core/chat/impersonate) | Isolated tool-based reply drafting with multi-draft selection |
| Feature | [Skills](/advanced/skills/) | Split large prompts into reusable on-demand knowledge packs |
| Infrastructure | [Unified generation layer](/operations/architecture/generation-layer) | Every AI backend shares one streaming, metering, and acknowledgment pipeline |
| Infrastructure | [Performance optimization](/operations/architecture/performance) | Faster startup, parallel resource loading, and lazy chat indexing |
| Infrastructure | [WebSocket proxy](/operations/architecture/ws-proxy) | Persistent multiplexed tunnel with stream offset resumption on unstable networks |
| Infrastructure | [Auth and quotas](/getting-started/deployment/auth-and-quota) | OAuth login, per-user accounts, and storage quota controls for shared servers |

For Luker's authoring and automation capabilities, see [Workbench](/advanced/workbench/), [Memory Graph](/advanced/memory-graph), [Orchestrator](/advanced/orchestrator/), [Search Tools](/extensions/search-tools), and [CardApp](/advanced/cardapp/).

## Architecture

### Preset decoupling

SillyTavern bundles API connection settings and generation presets into one object, causing model or prompt switches to overwrite each other.

Luker separates them: a **Connection Profile** defines endpoint, credentials, and model, while a **Chat Completion Preset** defines prompts and sampling parameters. Any preset pairs with any connection, enabling card-bound presets and saved profile reuse across plugins.

See [Preset Decoupling](/operations/architecture/preset-decoupling) and [API Connections](/core/connections).

### Incremental sync

Full-object saves serialize the entire chat file on every edit, magnifying network traffic and concurrent overwrite risk as chats grow.

Luker transmits only changed data: appended messages, line-indexed message patches, and deep-merged metadata. Each write validates an integrity UUID on the server and returns `409 Conflict` on concurrent edits. Settings follow the same incremental patch path.

See [Incremental Sync](/operations/architecture/incremental-sync).

### Backend real-time storage

Frontend-scheduled saves leave an unpersisted window where browser crashes or closed tabs lose recent edits and replies.

Luker persists arriving edits and generation results directly on the server, serializes client chat writes, confirms storage via Generation Acknowledge before returning responses, and supports scheduled chat backups.

See [Backend Real-Time Storage](/operations/architecture/backend-storage).

## Features

### Function-call runtime

Models vary in tool-calling support: some emit native structured tool calls, while others output plain text only.

Luker provides one runtime covering both native schemas and prompt-guided plain-text parsing, exposing identical tool registrations to extensions and users with per-connection toggle and retry settings.

See [Function Call Runtime](/operations/architecture/function-call-runtime).

### Card-bound presets and personas

Character cards can embed a recommended preset and character-dedicated personas that activate when opening the card and restore prior settings on exit. Bound items display markers in their selectors and travel on export and import.

See [Card-Bound Presets & Personas](/core/presets/card-bound).

### Request inspector

Request Inspector records live payloads, responses, durations, parse diagnostics, and token counts across streaming text, image generation, embedding, and rerank requests, operating independently from file storage quotas.

See [Request Inspector](/operations/diagnostics/request-inspector).

### Impersonate

Impersonate runs on an isolated Chat Completion request with structured tool output, dedicated connection and preset settings, and a multi-draft picker when multiple candidates are returned.

See [Impersonate](/core/chat/impersonate).

### Skills

Skills extract reusable writing rules, review checklists, and workflows out of monolithic system prompts into on-demand knowledge packs that agents load by name and that can ship inside character cards or presets.

See [Skills Overview](/advanced/skills/) and [Authoring Skills](/advanced/skills/authoring).

## Infrastructure

### Unified generation layer

The Unified Generation Layer consolidates request forwarding, SSE parsing, error normalization, token accounting, and generation acknowledgment into one backend pipeline shared across providers.

See [Unified Generation Layer](/operations/architecture/generation-layer).

### Auth and quotas

Shared instances support GitHub and Discord OAuth configured from the admin panel, per-user storage quotas, and server log inspection.

See [Auth & Quota](/getting-started/deployment/auth-and-quota).

### Additional operational improvements

- [API Connections](/core/connections) — reusable connection profiles, per-profile proxies, dynamic model lists, and prompt caching
- [Preset Groups](/core/presets/preset-groups) & [Prompt Groups](/core/presets/prompt-groups) — collapsible visual organization for large prompt and preset libraries
- [Hook Order](/operations/diagnostics/hook-order) — explicit per-event execution ordering for built-in and third-party extensions
- [Sync Overview](/operations/sync/) — direct LAN pairing and encrypted S3 synchronization across devices
