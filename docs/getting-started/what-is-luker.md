# What is Luker

::: tip What Luker Is
Luker is a refactored roleplay chat platform compatible with SillyTavern character cards, world info, chat logs, presets, and extensions, adding built-in memory, multi-agent orchestration, interactive CardApps, and backend infrastructure.
:::

## Core Capabilities

### Workbench

A unified workspace accessible via `Alt+W`, the wand menu → **Workbench**, or the corner entry control. Workbench brings together starter setup, prompt token breakdowns, local diagnostic suggestions, embedded Memory Graph, Orchestrator, and Image Generation views, and the **AI Assistant** for troubleshooting, live page operations, and editing presets, character cards, world books, memory structures, orchestration profiles, and image settings with inline diffs and undo support.

→ [Workbench](/advanced/workbench/)

### Memory Graph

A knowledge-graph memory system that extracts events, characters, locations, and plotlines from chats into linked typed nodes. Before a reply is generated, recall selects the nodes most relevant to the current scene and injects them into context through **LLM Recall** (multi-round model selection) or **RAG Recall** (vector retrieval and reranking). Extraction runs after each reply through the built-in pipeline or an orchestrator sub-agent.

→ [Memory Graph](/advanced/memory-graph)

### Orchestrator

Runs a planning pass before the creative model responds, supporting **Spec**, **Single Agent**, **Agenda**, **Loop**, and **Director** execution modes. Agent actions stream live in the **Run panel** dock and are recorded in **Workbench → Orchestration**. Orchestration configurations can bind to character cards and travel on export and import.

→ [Orchestrator](/advanced/orchestrator/)

### Skills

Reusable knowledge packs following the Anthropic Claude Skills format that agents load on demand. The default Director profile ships with bundled skills, and skills can travel inside character cards or presets.

→ [Skills](/advanced/skills/)

### CardApp and CardApp Studio

An embedded application runtime inside character cards with context APIs and lifecycle management, paired with **CardApp Studio**—a full-screen workspace featuring a syntax-highlighted editor, file tree, live chat preview, AI-assisted coding, and version history.

→ [CardApp Overview](/advanced/cardapp/) · [CardApp Studio](/advanced/cardapp/studio) · [Workbench AI Assistant](/advanced/workbench/ai-assistant)

### Card-Bound Presets and Personas

Character cards can embed dedicated chat completion presets and character-dedicated personas. Embedded presets and personas scope themselves to the active character card and travel through standard PNG and JSON card export and import.

→ [Card-Bound Presets & Personas](/core/presets/card-bound) · [Persona Management](/core/characters/personas)

### Search Tools

Adds web search to chats either as a callable tool for the creative model or as a pre-request agent that searches ahead of generation and writes results into world info.

→ [Search Tools](/extensions/search-tools)

### TTS and NPC Dialogue Attribution

Speaks replies aloud across local, cloud, and self-hosted speech providers with per-character voice maps. With NPC dialogue attribution enabled, a background pass identifies the speaker for each quoted line so distinct NPCs play with separate voices.

→ [TTS Setup & Voice Map](/extensions/tts/) · [TTS NPC Dialogue Attribution](/extensions/tts/npc-attribution)

### Regex Scripts and Scope Control

Rewrites chat display, saved chat files, main prompts, plugin requests, and plugin replies through global, character-scoped, preset-embedded, and plugin-registered regex rules.

→ [Regex Basics](/extensions/regex/) · [Regex Scope](/extensions/regex/scope) · [Plugin Regex Providers](/extensions/regex/provider)

### Chat Merge and Split

Splits a chat at any turn or merges chats together while keeping branch history aligned.

→ [Chat Merge and Split](/core/chat/merge-split)

### Sync, Backup, and Migration

Synchronizes selected chats, cards, world info, and settings across paired LAN devices or encrypted S3 storage, alongside category-level ZIP backup and restore, one-time LAN migration, and first-run onboarding import of existing app settings and extension configurations.

→ [Sync Overview](/operations/sync/) · [LAN Sync](/operations/sync/lan-sync) · [S3 Sync](/operations/sync/s3-sync) · [User Settings & Interface](/core/settings/user-settings#backup-migration-and-storage)

### Standalone Apps

Runs the full server and interface as a standalone app on macOS, Windows, Linux, Android, iOS, and HarmonyOS, with popup update guidance that detects Docker deployments and presents matching update steps.

→ [Desktop App](/getting-started/clients/desktop) · [Android App](/getting-started/clients/android) · [iOS](/getting-started/clients/ios) · [HarmonyOS App](/getting-started/clients/harmonyos)

### Diagnostics, Auth, and Quotas

Provides the **Request Inspector** for tracing generation, image, embedding, and rerank calls, a frontend/server **Logs** viewer with bundled debug exports, and GitHub / Discord OAuth authentication with per-user storage quotas.

→ [Request Inspector](/operations/diagnostics/request-inspector) · [Logging](/operations/diagnostics/logging) · [Authentication and Quotas](/getting-started/deployment/auth-and-quota)

## Technical Architecture Highlights

Luker rewrites key parts of the frontend-backend stack to improve reliability, bandwidth efficiency, and extensibility:

- **Function Call Runtime** — unified tool execution supporting both native tool calls across OpenAI, Claude, Gemini, and compatible APIs and plain-text tool protocols for models lacking native support. → [Function Call Runtime](/operations/architecture/function-call-runtime)
- **WebSocket Proxy** — multiplexed realtime channel between browser and server for streaming updates and background tasks. → [WebSocket Proxy](/operations/architecture/ws-proxy)
- **Incremental Sync** — transmits only changed deltas on save with debouncing and conflict detection to reduce bandwidth usage. → [Incremental Sync](/operations/architecture/incremental-sync)
- **Backend Real-time Storage** — runs generation and persists data on the backend so closing a tab or switching networks keeps active replies running and reconnects automatically. → [Backend Real-time Storage](/operations/architecture/backend-storage)
- **Unified Generation Layer** — routes main chat and plugin requests through a shared pipeline supporting saved connection profiles and reusable presets. → [Unified Generation Layer](/operations/architecture/generation-layer)
- **Preset Decoupling** — separates API connection fields from sampling and prompt parameters so models and prompt presets combine freely. → [Preset Decoupling](/operations/architecture/preset-decoupling)
- **Performance** — optimizes startup, list rendering, lazy media loading, and large-chat responsiveness across desktop and mobile. → [Performance](/operations/architecture/performance)

→ [Architecture & Improvements Overview](/operations/architecture/overview)

## Everyday Usability

- **Undo Toast** — offers immediate recovery prompts after deleting chats, character cards, presets, World Info entries, or prompts, and after switching prompt order in Prompt Manager.
- **Structured Card Authoring** — [per-message variables](/core/macros/variable-op-log), the [state system](/core/macros/state-system), [World Info activation trace](/core/world-info/trace), and [preset-associated World Info](/core/presets/world-info).
- **Interface Controls** — [User Settings & Interface](/core/settings/user-settings) with category search, chat tools panel, immersive mode, mobile background keep-alive, completion notifications, dynamic model lists, collapsible prompt and preset groups, and [Themes](/core/settings/themes).

## SillyTavern Data Compatibility

| Data Type | Compatibility |
|---|---|
| Character Cards (PNG / JSON) | Bidirectional import and export |
| World Info / Lorebook | Direct reuse |
| Chat Logs | Direct reuse |
| Chat Completion Presets | Direct reuse |
| Extensions | Compatible, with isomorphic-git fallback |
| User Settings | Direct reuse |

Luker stores exclusive subsystem data such as Memory Graph and orchestration state in separate state files, allowing bidirectional migration between SillyTavern and Luker. Back up your data directory before migrating.

## Next Steps

→ [Quick Start](/getting-started/quick-start) · [Migration from SillyTavern](/getting-started/migration/from-sillytavern)
