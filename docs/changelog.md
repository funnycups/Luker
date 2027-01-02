---
outline: 2
---

# Changelog

This changelog covers every Luker release, from v1.0.0 to the current development version.

## Unreleased

<details>
<summary>Detailed changes</summary>

### Client Apps

- Fixed text input prompts failing to open in the desktop app.
- Added Generation Complete Notification support to the HarmonyOS app across chat replies, AI Assistant, and Image Studio, clearing delivered alerts automatically when returning to the app.
- Fixed Android background keep-alive prematurely clearing ongoing progress notifications, suppressing background completion and failure alerts, and keeping idle background pages active, and clear delivered completion notifications automatically when returning to the Android and iOS apps.

### Connections & Models

- Removed the OpenAI external model toggle and always display models returned by the API at the top of the model list.
- Restricted legacy reverse-proxy warnings to Proxy Server URL connections and corrected misleading endpoint and proxy-password notices.
- Fixed API key manager key codes, masked suffixes, state badges, and action buttons losing readability under light themes, and aligned inline code styling with light themes.
- Decoupled reasoning templates from Chat Completion connection profiles, fixing active reasoning templates being cleared when switching profiles.

### Platform

- Added prebuilt native core packages for Android Termux on arm64, arm, and x64.
- Fixed macro brace unescaping at the request boundary corrupting JSON escape sequences in tool messages and code payloads by moving <span v-pre>`\{{`</span> decoding into single-pass macro evaluation and skipping macro substitution on tool messages.
- Fixed custom reasoning tag auto-parsing when streaming replies begin with whitespace, prior to chat persistence, and across non-last message swipes.
- Automatically apply reasoning parsing, variable macro extraction, and message events when reopening chats containing server-persisted replies.
- Reduced redundant DOM writes and broad style recalculation when reopening the User Settings and Backgrounds drawers in long chats.
- Fixed deleting a character together with its bound lorebook failing with a server error when the characters directory contains plain PNG images without character card metadata.
- Logged native core activation status on server startup with guidance to install missing prebuilt packages or identify unsupported platforms, and included native core runtime status in admin diagnostics exports.

### Server Plugins

- Separated optional dependencies from required dependencies in server plugin status, displaying missing package names and reporting skipped optional packages after installation.

### Themes

- Adapted global controls, regex highlighting, hover states, and extension panels to light themes, and fixed theme resolution for standalone dialogs and the built-in preset viewer.

### Workbench

- Enabled sandboxed CPython `python3` execution inside virtual filesystem shell sessions across desktop, server, Termux, and Android runtimes with automatic capability reporting to AI Assistant, `luker-cli`, and MCP clients.

</details>

## v2.11.0-rc.3 (2027-01-01)

- **Cross-Platform C++ Native Core & Rewrites**: Shipped the C++ native core across official Docker images, desktop installers, and prebuilt packages for macOS, Linux, and Windows, rewrote and upgraded HuggingFace BPE tokenization, local vector search, PNG codecs, and character card image handling, and upgraded server outbound HTTP transport to HTTP/2.
- **Security Hardening & Execution Approval**: Added per-character source review approval for CardApp execution and end-to-end custom tool approval for Multi-Agent Orchestrator, tightened authentication, reverse-proxy, CORS, storage quota, and archive and image decode safeguards, and strengthened desktop and mobile app bridges and official update verification.
- **ChatGPT Plan Access & API Key Manager Redesign**: Added Sign in with ChatGPT plan access with multi-account switching for OpenAI Responses, redesigned the API key manager with single-click activation, cross-provider search, usage badges, and batch deletion, and integrated saved key selection into Workbench connections.
- **Server-Backed Workbench History & Performance**: Migrated Workbench Change history and run history to server storage with live cross-device synchronization, recorded persistent writes automatically as undoable turns, added batch deletion and export across studios, and optimized long AI Assistant conversations and streaming message updates.
- **Stability, Performance & Bandwidth Optimization**: Enabled WebP thumbnails by default with improved image caching and loading to cut bandwidth usage, optimized startup speed and server memory usage, and fixed chat transition save races, scroll jumps, and backup restore stability issues.

<details>
<summary>Detailed changes</summary>

### Documentation

- Rewrote the documentation landing page headline and feature cards, and refreshed the opening highlights in the GitHub READMEs.
- Updated the [Workbench](/advanced/workbench/), [CLI & MCP Server](/advanced/workbench/cli-and-mcp), [Admin Panel](/getting-started/deployment/admin-panel), [Remote Access](/getting-started/deployment/remote-access), [Device Authorization & Personal Access Tokens](/development/device-auth), [Extension API Reference](/development/extension-api/), [Frontend Plugin Development](/development/frontend-plugin), and [Server Plugin Development](/development/server-plugin) guides for server-backed turn history, automatic turns, version update notices, WebP thumbnail defaults, hardened reverse-proxy headers, and updated plugin APIs.

### Workbench

- Added saved API key selection and a direct key manager entry to the Workbench API connection form and saved connections header.
- Backed Workbench Change history with server-side turn persistence and live WebSocket synchronization so edits from AI Assistant, `luker-cli`, and MCP clients appear and undo consistently across browsers.
- Migrated Run Panel and Orchestra Lens run history from browser storage to server global state for cross-device persistence.
- Recorded persistent virtual filesystem writes automatically as undoable turns returning a turn identifier, grouped recursive directory uploads and multi-edit shell runs automatically, and removed manual transaction begin and commit parameters from `luker-cli` and MCP tool schemas.
- Fixed virtual filesystem undo coverage for newly created chats, character and chat renames, mixed text and binary CardApp files, and empty Memory Graph edge logs, and completed live browser cache rehydration for Moving UI presets, character sprites, user avatars, extension skills, and chat settings deltas.
- Added automatic standard-error update notices and environment version diagnostics in `luker-cli` and the built-in MCP server when the local CLI is older than the connected server or installed harness skills lag behind the CLI package.
- Fixed saved Personal Access Token origin isolation, loopback multi-user and Basic Auth login fallback, header clearing without re-login, and strict subcommand validation in `luker-cli`.
- Isolated virtual filesystem shell execution into a dedicated worker thread bundled with mobile runtimes and bounded diff work during large-file bulk replacements.
- Added direct list deletion, multi-select batch deletion, and batch export for conversations across AI Assistant, Image Studio, and CardApp Studio, plus one-click clearing of all sessions in Image Studio and CardApp Studio.
- Optimized opening and rendering performance for long AI Assistant conversations by paginating earlier messages on demand and lazily mounting collapsed tool traces and diff details.
- Fixed the Workbench top bar entry hiding top bar icons under custom themes with evenly distributed or layered top bar layouts.

### CardApp

- Added a per-character approval dialog before executing untrusted CardApps, allowing source file inspection before trusting and running, revoking trust automatically when importing or replacing a card, and trusting local edits saved through the editor or CardApp Studio.

### Multi-Agent Orchestrator

- Extended custom tool security approval to standalone preset imports and pre-run execution checks with expandable code inspection and per-run skipping, stripping saved approvals during configuration backup import and export while revoking them on card replacement or removal.
- Fixed delayed compact layout updates when resizing Orchestra Lens across width thresholds and prevented redundant mode menu rebuilds or accidental dismissal during re-renders.

### Skills

- Enforced streaming size, file count, and path safety limits when extracting embedded skill archives and aborted skill URL imports when the client disconnects.

### Image Generation

- Fixed image generation preset creations, renames, and deletions losing changes if settings updated while a confirmation dialog was open, and prevented stale async option loads from overwriting newly selected presets during rapid switching.

### Platform

- Bundled the compiled native engine into official Docker images and added prebuilt platform package installation and resolution for macOS, Linux, and Windows.
- Added native HuggingFace BPE tokenization with concurrent load protection, upgraded the native PNG codec, and added JPEG EXIF orientation correction and compressed character card metadata reading and cleanup.
- Replaced the JSON local vector store with a binary SIMD native vector index featuring automatic one-time legacy index migration, and stopped read-only vector queries from creating empty index directories.
- Upgraded server outbound HTTP transport to negotiate HTTP/2 and HTTP/1.1 via TLS ALPN across direct, HTTP, HTTPS, SOCKS, and PAC proxy connections with HTTP/2 connection keepalive, private-address filtering, bounded streaming response reads, and disconnect cancellation.
- Optimized Git management for third-party extensions and server plugins to list remote branches without downloading history, fetch target branches shallowly on switch, and automatically keep repositories shallow while reclaiming obsolete Git caches during updates.
- Switched streaming message and reasoning updates to incremental DOM morphing so user-toggled collapsible details blocks and live media attributes stay intact during streaming and fade-in rendering.
- Rewrote quote highlighting and style-tag scanning with linear scanners to prevent hangs on very long messages, switched chat search previews to inert HTML parsing, and escaped group avatar attributes as well as names in persona lock prompts and notifications.
- Enforced image decode pixel budgets across JavaScript and native decoders, fixed PNG decoding failing when large metadata chunks appear before image data, and switched character card and sprite ZIP archive imports to bounded streaming disk extraction.
- Enforced HTTP Basic Auth across all listen modes, blocked passwordless automatic and form logins behind reverse proxies while guiding account recovery, bound GitHub and Discord OAuth state to signed sessions, and hardened signup and OAuth rate limits and login redirect validation.
- Hardened forwarded IP parsing and Host whitelist validation with Cloudflare header priority when enabled, changed default CORS origins to empty, and hardened CORS proxy redirect handling and credential stripping.
- Switched multi-user write quotas to net storage growth covering user avatars and all persistent writes, scoped multipart upload parsing to upload routes with lease-protected restore sessions, and added WebSocket payload limits and bridge socket cleanup.
- Fixed HTTPS requests to IP-address endpoints failing TLS certificate verification when routed through HTTP or SOCKS proxies.
- Fixed queued chat saves, debounced writes, and saves or integrity updates triggered during chat transitions, world book renames, or temporary character switches overwriting newly loaded chats or clearing saved messages and metadata on disk.
- Fixed chat branching, export, rename, merge, split, deletion, and message reload actions continuing after a failed chat save and discarding unsaved edits.
- Fixed rapid repeated clicks on chat branch or checkpoint actions creating duplicate branches and corrupting active chat metadata or snapshot state across chat switches.
- Fixed message patches that merge chat metadata not updating the client metadata snapshot and triggering a subsequent metadata patch conflict.
- Fixed chat scroll positions jumping to earlier messages or the start of the latest message when switching back to the browser, resizing the viewport, or rehydrating synced settings.
- Fixed on-demand frontend bundle compilation retaining bundler and WebAssembly memory in the main server process by isolating builds into a short-lived subprocess.
- Moved device-local UI state including drawer open and pin states, list pagination, sort and filter views, and temporary caches out of server settings into account-scoped browser storage, and eliminated unintended settings saves and empty settings-update broadcasts during startup, viewport resizes, character switches, and no-op saves.
- Fixed Firefox bypassing local HTTP cache revalidation for thumbnails and static user images while preserving upstream no-store responses on transient images, and fixed session refreshes invalidating cached thumbnails and CardApp files across page reloads.
- Changed the default generated thumbnail format to WebP with an Admin Panel option, added lazy loading to group avatar templates and lowered fetch priority for list avatar templates, and limited folder preview avatars in the character list to the visible row.
- Fixed clicking Create API Token under Account → API Tokens opening a blank page.
- Fixed collapsed Impersonate dropdowns rebuilding preset options on unrelated settings saves.
- Fixed frontend performance monitoring counting startup grace-period stalls in post-grace alerts, and disabled implicit CSS transitions in Memory Graph Lens, Orchestra Lens, and Run Panel under reduced motion preferences.

### Connections & Models

- Added Sign in with ChatGPT plan access for OpenAI Responses alongside API keys, supporting automatic local browser callbacks, manual redirect URL paste for personal self-hosted deployments, multi-account switching, and credential isolation across Connection Manager and Workbench.
- Redesigned the API key manager with single-click row activation, multi-provider viewing, search filtering, connection usage badges, and batch deletion of selected or unused keys.
- Disallowed PAC proxy URLs in per-request network proxy configurations, restricting per-request proxies to HTTP, HTTPS, and SOCKS.
- Fixed the hidden Custom Provider key selector populating all saved API keys repeatedly during startup and unrelated settings updates.

### Presets

- Fixed prompt title hover effects triggering full-page layout while scrolling the Prompt Manager list and enabled off-screen row containment.
- Fixed character-bound chat completion presets passively writing back unchanged settings on unrelated saves, and fixed saved presets omitting default built-in prompts falsely prompting about unsaved changes when switching presets.

### Storage & Sync

- Optimized filesystem settings partial updates to reuse unchanged partitions within a transaction and switched large settings backup deduplication to bounded streaming chunk comparisons to reduce server memory spikes.
- Collapsed batch character, preset state, world book, and global state reads into single-transaction services, streamed LAN Sync loose Git object writes without full-object memory buffering, and blocked prototype and invalid array-index traversal in storage and character patch paths.
- Hardened SQLite online backup serialization and native transaction rollback semantics, fixed file-backed chat loading on Windows line-ending blank lines and Unicode case folding in native chat search, and improved native Git pack streaming, shallow boundary handling, and corrupt ref errors.
- Fixed overwrite restores wiping the global extensions directory when a backup archive contains no global extension entries, added global extensions extraction and rollback snapshots for cross-mode restores, and made the storage migration CLI honor the configured global extensions path with global extensions opt-in by default.
- Fixed cross-engine backup restores dropping entries inside wrapped directory prefixes and failing verification on legacy chat headers without metadata objects, and fixed backup restores misrouting global third-party extension paths into user extensions or displaying an empty restore as successful.
- Restricted cross-mode restore scratch database credentials to administrators, bounded backup and Git metadata reads, and excluded link-local addresses with disconnect cancellation during LAN migration.
- Fixed blurry LAN Sync pairing QR codes by snapping SVG dimensions to integer module multiples.

### Extension API

- Added the live server turn update broadcast event for frontend extensions and exposed an API key manager launcher on the secrets extension context.

### Server Plugins

- Blocked server plugin installation, update, and dependency installation requests and disabled their Admin Panel controls when server plugins are disabled, and passed script-ignore flags when installing plugin npm dependencies.
- Extended the server plugin host context and TypeScript declarations with batch preset state reads, batch secret deletion, asynchronous optional-identifier AI turn creation, source attribution, revert status fields, and automatic turn creation on persistent virtual filesystem writes.

### Client Apps

- Bundled per-architecture native engine modules into desktop app packages.
- Fixed embedded servers in the Android, iOS, and HarmonyOS apps continuing to use startup proxy settings after system proxy or network changes.
- Restricted in-app update downloads in the desktop and Android apps to official GitHub Releases HTTPS URLs with installer filename validation.
- Hardened WebView native bridge origin checks across Android, iOS, and HarmonyOS by splitting privileged Android bridge channels, removing the iOS release debug endpoint setter, sanitizing HarmonyOS download filenames, switching the embedded HarmonyOS server to dynamic local port selection, and automatically pruning old diagnostic export bundles.

</details>

### New Contributors

* @leaf17421-max made their first contribution in https://github.com/funnycups/Luker/pull/134

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.11.0-rc.2...v2.11.0-rc.3

## v2.11.0-rc.2 (2026-12-29)

### Workbench

- Added global custom HTTP header support for `luker-cli` and the built-in MCP server via CLI flags, environment variables, and origin-scoped configuration with cross-origin redirect protection and reverse-proxy authentication diagnostics.

### Memory Graph

- Fixed legacy Memory Graph data migration running while a chat is still loading and triggering duplicate startup and chat-switch runs.

### Client Apps

- Fixed Android app upgrades failing to start the embedded server when updated runtime files shared the same byte length as the previous version.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.11.0-rc.1...v2.11.0-rc.2

## v2.11.0-rc.1 (2026-12-29)

- **CLI, MCP Server & Virtual Filesystem**: Added `luker-cli`, the lightweight standalone `@funnycups/luker-cli` package, a built-in stdio MCP server, and local AI tool skill installation while extending the server virtual filesystem with raw binary transfer, directory operations, multi-user storage quota enforcement, and administrator-only server performance diagnostics for external coding agents and MCP clients.
- **Personal Access Tokens & Device Authorization**: Added per-user Personal Access Token management under Account → API Tokens alongside RFC 8628 OAuth 2.0 Device Authorization with RFC 8414 discovery and a standalone browser approval page.
- **Extension Skills & Memory Graph Recall**: Enabled frontend extensions to ship read-only skills projected into the virtual filesystem with built-in Multi-Agent Orchestrator and Memory Graph skills, added live mutation broadcasts for zero-reload extension updates, fixed bucketed RAG reranking order, and added a minimum similarity threshold for Memory Graph RAG recall.

<details>
<summary>Detailed changes</summary>

### Documentation

- Added the [CLI & MCP Server](/advanced/workbench/cli-and-mcp) guide with Quick Start and external AI integration walkthroughs and the [Device Authorization & Personal Access Tokens](/development/device-auth) guide with API references, and updated the [AI Assistant](/advanced/workbench/ai-assistant), [Memory Graph](/advanced/memory-graph), [Frontend Plugin Development](/development/frontend-plugin), and [Server Plugin Development](/development/server-plugin) documentation.
- Refreshed the GitHub README feature overview, documentation links, CLI and MCP highlights, and Lens-themed demo previews alongside updated Lens-themed screenshots for the recipe and CardApp walkthrough guides.

### Workbench

- Added the `luker-cli` command-line client, lightweight standalone `@funnycups/luker-cli` npm package, built-in stdio MCP server, and local AI tool skill installer exposing Luker's virtual filesystem, bidirectional local file transfer, live browser interaction, log and performance diagnostics, and three-way non-destructive undo to external coding agents and MCP clients.
- Extended the server virtual filesystem with raw binary transfer, file metadata queries, directory listing and creation, move, rename, recursive removal, undo turn enumeration, and multi-user storage quota enforcement covering session scratch files, and added user stats, active generation tracking, and administrator-only server performance diagnostics to runtime views.

### Memory Graph

- Fixed bucketed RAG recall applying per-type quotas before reranking instead of reranking each full bucket first.
- Added a configurable minimum vector similarity threshold for RAG recall.
- Added a roleplay usage tip on the RAG rerank toggle.

### Skills

- Projected enabled frontend extension skills read-only into the virtual filesystem and skill index for AI Assistant, `luker-cli`, and MCP clients, and bundled built-in extension skills for Multi-Agent Orchestrator and Memory Graph.

### Platform

- Added per-user Personal Access Token management under Account → API Tokens and RFC 8628 OAuth 2.0 Device Authorization with RFC 8414 discovery and a standalone browser approval page.
- Fixed mobile chat scroll positions jumping upward when dismissing the on-screen keyboard, returning from the background, resizing the viewport, or scrolling history in browsers without scroll anchoring.
- Fixed a response mismatch with SillyTavern on new solo chat reads that caused third-party extensions inspecting chat loads to treat new chats as failed reads and block saving.

### Extension API

- Supported declaring skill directories in frontend extension manifests with optional extension-skill inclusion in skill listing APIs, and added a virtual filesystem mutation broadcast event enabling subscribed extensions such as Multi-Agent Orchestrator to refresh live state without reloading.

### Server Plugins

- Extended the server plugin AI virtual filesystem API and TypeScript declarations with raw binary read and write, file metadata, directory listing and creation, move and rename, recursive removal, and undo turn listing and summary methods.

### Client Apps

- Fixed embedded Android and HarmonyOS runtimes failing on temporary file operations when the system temporary directory is inaccessible.
- Fixed embedded mobile servers failing during server plugin Git installs and updates, S3 sync, and Google Translate voice synthesis.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.11.0-beta.2...v2.11.0-rc.1

## v2.11.0-beta.2 (2026-12-28)

- **Unified AI Assistant & Workbench**: Consolidated Q&A, AI Iteration, Completion Preset Assistant, and Character Editor Assistant into AI Assistant with a sandboxed virtual filesystem, live UI sync, inline diffs, cross-reload undo, context compaction, custom tools, file attachments, completion notices, automatic performance diagnostics, and conversation import and export.
- **Performance, Memory & Load Optimization**: Switched SQLite, MySQL, and PostgreSQL storage for chats, settings, and World Info to incremental records, linked a native core into mobile builds with SQLite as the default for fresh mobile installs, and added memory-budgeted caches, on-demand WebP delivery, off-screen image hibernation, deferred automatic backups, on-demand loading for heavy frontend and backend modules, and drag-and-drop sorting optimizations.
- **UI, Themes & Authoring Refresh**: Reorganized User Settings by task and separated theme styles from per-role reading typography with font management and live previews, added offline LaTeX math rendering, tool-based multi-draft Impersonate, pinch-to-zoom image previews, Character Card V3 storage and export dialogs, and a visual server config center.
- **Connections, Models & Multimodal Support**: Added image tool results, native main-chat document attachments, unified custom Base URLs and keyless endpoints across providers, and a synced global Background auxiliary tab while fixing reasoning replay, tool signatures, proxy isolation, and profile switching.
- **Image Generation Upgrades**: Redesigned Image Generation settings by backend capability, added native resolution tiers alongside NovelAI Diffusion V5 and Precise Reference, and fixed aspect ratio handling, background aborts, and Workbench freezes.
- **Atomic Storage, Sync & Trash Recovery**: Moved core character, chat, World Info, preset, and theme lifecycle operations to atomic server actions with short-term trash undo, enhanced LAN pairing and keyed sync conflict merging, and resolved database backup, Clean-Up, corrupted data isolation, and sync stall bugs.
- **Client App Improvements**: Added selectable data directories and stronger background keep-alive for Android Full, exposed iOS Full data in the Files app and USB sharing, and fixed system bar theming, popup windows, back-gesture handling, and authenticated iOS downloads.
- **World Info, Presets, Security & Upstream Sync**: Tracked SillyTavern 1.20.1, redesigned lorebook binding dialogs, hardened extension, server plugin, session, and outbound network security, and fixed Prompt Manager filter dragging, card-bound preset conflicts, and preset-switch lag.

<details>
<summary>Detailed changes</summary>

### Documentation

- Overhauled the documentation site with Quick Start and Full Guide reading modes, an interactive Regex Scope Simulator, refreshed screenshots, and legacy route redirects.
- Added the [Admin Panel](/getting-started/deployment/admin-panel) guide, updated the server configuration reference with cross-links across deployment, migration, diagnostics, and sync guides, and fixed wide Markdown tables overflowing on desktop.
- Added the [Impersonate](/core/chat/impersonate) guide covering isolated settings, tool-based reply submission, and multi-draft selection.
- Rewrote the [Workbench](/advanced/workbench/) guide around unified AI Assistant, relocated [CardApp Studio](/advanced/cardapp/studio) and walkthrough guides under CardApp, and updated the [Skills](/advanced/skills/management), [Image Generation](/extensions/image-generation), and recipe walkthrough guides.
- Updated the [Server Plugin Development](/development/server-plugin) and [Extension API Reference](/development/extension-api/) guides for World Info, presets, themes, settings, groups, font library, short-term trash, server-side AI virtual filesystem, atomic lifecycle methods, popup options, chat integrity and trash lifecycle events, state namespace enumeration, Workbench skill scope, Workbench agent tools, strict secret resolution, skill inspection, character export specifications, UI primitives, and TypeScript declarations.

### Workbench

- Unified Q&A, AI Iteration, Completion Preset Assistant, and Character Editor Assistant into AI Assistant with live troubleshooting, sandboxed virtual filesystem operations, prompt dry-run simulation, isolated regex testing, live browser UI inspection and interaction, and direct editing across character cards, world books, presets, skills, Memory Graph, Multi-Agent Orchestrator, Image Generation, and persistent states.
- Covered themes, custom CSS, cross-character and group chat histories, editable chat logs, floor-state commit logs, character creation, renaming, and deletion with Trash-backed undo, atomic global preset and world book renaming, CardApp workspace files, fonts, backgrounds, avatars, sprites, runtime source views, and administrator server configuration through AI Assistant's virtual filesystem and live interface sync.
- Added immediate live UI refresh, inline collapsible unified diff cards, and cross-reload three-way non-destructive undo for AI Assistant edits with explicit conflict reporting on overlapping manual changes.
- Added a header context-usage ring, manual context compaction, and automatic proactive or overflow context compaction with expandable summary dividers in AI Assistant.
- Added Custom tools management under Workbench → Settings with a built-in web search and webpage reader tool, a syntax-highlighted JavaScript editor, and extension-registered agent tools.
- Added direct AI launch buttons on the Character Card Editor, World Info panel, and OpenAI Preset Manager toolbars alongside guided post-replace world book diff staging and merging in AI Assistant.
- Simplified background AI routing to per-target overrides, shared Workbench defaults, and global auxiliary settings, removing duplicate model and preset slots from Memory Graph, Multi-Agent Orchestrator, and CardApp Studio while exposing connection profile and generation preset selectors directly in native extension settings when Workbench is disabled.
- Extended Config snapshot backups to preserve per-target preset overrides and Workbench skill settings, automatically migrating legacy iteration preset bindings and dropping deprecated request-binding fields when importing older Config snapshot backups and Preset Packs.
- Added file attachment support in AI Assistant alongside images, persisting uploaded files per session with branch copying and session cleanup, mounting them read-only in the virtual filesystem for on-demand inspection, and sending supported document files natively when enabled.
- Added in-app completion notices with one-click session jump-back and optional background system notifications controlled by User Settings Generation Complete Notification for AI Assistant and Image Studio.
- Added automatic cross-platform page performance monitoring with a centered alert dialog for event blocking, sustained long frames, critical memory pressure, and recovered renderer exits, routing directly into a new AI Assistant investigation session with read-only diagnostics, confirmation before edits, and post-fix verification.
- Persisted intermediate tool execution progress and undo diffs incrementally during AI Assistant, Image Studio, and CardApp Studio runs so follow-up messages continue from saved steps after errors or disconnects.
- Added conversation export and import for AI Assistant, Image Studio, and CardApp Studio, exporting text-only sessions as JSON and bundling attached files or generated studio images as self-contained ZIP archives.
- Stored AI Assistant conversations in global state across chat switches while keeping legacy chat, character, and preset conversations readable in their original context.
- Passed the active interface language into AI Assistant runtime context and localized performance alert summaries and prefilled launch drafts across languages.
- Preserved, displayed per turn, and enabled copying of intermediate assistant text produced before tool calls during multi-turn AI Assistant runs and interruptions.
- Locked Workbench asynchronous actions and AI Assistant fork and edit controls during in-flight writes and sends to prevent duplicate submissions and concurrent write conflicts.
- Updated the Workbench duplicate preset entry diagnostic rule to trigger only on exact normalized text matches and completed Simplified and Traditional Chinese translations for Memory Graph, Multi-Agent Orchestrator, and Web Search settings in Workbench.
- Fixed AI Assistant chat scroll unpinning from the bottom during tool step updates, container resizes, and deferred layout while preserving turn DOM nodes across streaming updates.
- Fixed multi-option segmented controls in Workbench extension settings overflowing narrow mobile containers, interface lag during frequent updates while Workbench or confirmation dialogs are open, and multi-lorebook chat contexts concatenating lorebook lists into a single string.

### CardApp Studio

- Relocated CardApp Studio into the built-in CardApp extension and unified its AI connection and preset configuration under CardApp settings and Workbench → API & Presets.
- Enforced character card authoring rules preventing CardApp Studio tools from altering system prompt or post-history instructions, removed fuzzy indentation patch fallbacks in favor of explicit ambiguous-anchor errors, isolated runtime operations to the active character, aborted pending approval and conflict dialogs on stop, displayed initialization diagnostics without stack truncation, and fixed empty repository commit-log queries and floating menu clicks closing immediately.
- Fixed CardApp Studio edit conflicts failing to rebase against current file content, parsing plain-text conflict resolutions as JSON, and displaying unlocalized conflict dialogs.

### Multi-Agent Orchestrator

- Removed fixed wall-clock timeouts in research loop mode and length truncation on custom tool names, descriptions, and bodies, resolved agent skill visibility along the preset inheritance chain, and fell back to a standalone popup when opening the orchestration run panel with Workbench disabled.
- Fixed orchestration state load failures clearing cached snapshots, model option load failures failing silently, and the orchestration view overflowing on narrower desktop widths, leaving popovers open when hidden, or desynchronizing when disabled.

### Memory Graph

- Removed count and character caps on Memory Graph recall quotas, keyword and neighborhood searches, and filter-rule AI diagnostics, preserved sparse character-level overrides, and automatically synchronized vector indices after session edits.
- Fixed Memory Graph load failures returning an empty graph silently, recall debugging parameter mismatches, switching chats failing to abort active recall requests, chat deletion leaving cached memory state behind, and Workbench-dependent AI edit buttons remaining visible when Workbench is disabled.

### Skills

- Added the dedicated Workbench skill scope isolated from roleplay scopes, shipped bundled Workbench assistant skills manageable in Browse bundled, and added interactive skill chips with Manage skills... under Workbench → Settings.
- Added HTTP link support, private-address filtering, per-hop redirect validation, and download size limits for skill URL imports, enforced SKILL.md frontmatter name consistency on writes and renames, and removed the default 10-result cap on skill content searches.

### Image Generation

- Redesigned the Image Generation settings panel by backend capability with pixel budgets, native resolution tiers for Google AI Gemini 3, Imagen 4, OpenRouter, and xAI Grok Imagine, default aspect ratios, live dimension previews, natural-language prefix reminders, collapsed classic trigger options, and a Workbench Image Studio top-bar shortcut while fixing ignored dynamic aspect ratios, distorted oversized clamping, and unsupported parameters.
- Added NovelAI Diffusion V5 support, covering V5 Full, V5 Curated, V5 Full Medium Effort, and multi-image Precise Reference with character, style, and outfit references.
- Fixed missing ComfyUI workflows falling back silently to the default template and added Basic authentication forwarding and query-parameter encoding for ComfyUI job submission, history polling, and image downloads.
- Removed prompt truncation on failed AI illustration placeholders, added activity locking and cancellation forwarding to character profile chats, synced dimension displays when toggling NovelAI Anlas protection, and surfaced character profile read errors explicitly.
- Fixed opening Image Generation in Workbench freezing the application or sending repeated ComfyUI workflow requests, and fixed image generation failing or aborting when switching the app to the background before the result finishes returning.

### TTS

- Fixed the GPT-SoVITS-Adapter endpoint field failing to populate saved values or persist edits.
- Fixed script injection risks in TTS voice previews and voice mapping lists, redacted credentials and tokens from TTS debug and save logs, and fixed NPC dialogue attribution skipping completion waits, shifting multi-paragraph utterance indices, and misaligning repeated or reordered lines.
- Fixed duplicate TTS audio event listeners, cancelled utterances still playing asynchronously, preview audio URL leaks, hanging Kokoro worker requests and fixed initialization timeouts, unknown provider field errors, swallowed Fish Audio server errors, and missing default Google native voice initialization.

### Platform

- Switched PNG character card storage to single-chunk Character Card V3 format and replaced the export menu with an export dialog supporting PNG and JSON formats, V3, V2-compatible V3, and V2 specifications, and optional character skill bundling.
- Now tracks SillyTavern 1.20.1.
- Unified outbound proxy routing across the server, update checks, and Git and npm self-updates, honoring configured request proxies, proxy environment variables, and Windows, macOS, and Linux system proxy and PAC settings while strengthening proxy credential redaction in logs and errors.
- Replaced the raw YAML config page under Account → User management → Server → Config with a categorized visual server config center featuring cross-section search, URL-extracting import domain whitelist management, live reload for common runtime settings, pending-restart tracking, external override indicators, and a Raw YAML editor view.
- Added interactive import domain approval for administrators with one-time or permanent persistence, per-hop redirect whitelist validation, live import whitelist reloading, and clear rejection errors for non-whitelisted URL imports.
- Reorganized the User Settings drawer into task-based category panels with responsive sidebar and tab navigation, persistent setting descriptions, collapsible more-options sections, environment-aware control filtering, and cross-category search.
- Unified dropdown selectors and World Info keyword tag inputs onto self-developed controls across Workbench, Preset Manager, Connection Profile, World Info, Memory Graph filters, and high-frequency settings panels.
- Updated Impersonate to submit replies through tool calls and open a draft picker modal with optional labels, fill, and fill-and-send actions when multiple candidates are returned.
- Added the Scroll to start of new messages option under User Settings to align new replies and swipes to the start of the message.
- Added offline LaTeX math rendering across chat messages and AI Assistant, upgraded AI Assistant to full Markdown rendering with nested formatting, syntax-highlighted code blocks, blockquotes, and tables, and added collapsible details rendering to the in-app What's New and Update Center modals.
- Restored automatic word wrapping for standard message code blocks and added a per-block word-wrap toggle alongside the copy button while keeping oversized single-line blocks horizontally scrollable.
- Unified native popup styling with Workbench and migrated What's New, Update Center, onboarding, and Web Search confirmation modals onto the native popup.
- Added continuous pinch-to-zoom, wheel zoom, and zoomed panning to chat image and AI illustration previews, and opened run-panel images in a viewport-fitted in-page zoomable viewer.
- Blocked symbolic links during third-party extension installation, updates, branch switches, and static serving alongside dot-prefixed hidden files, restricted unauthenticated static access in multi-user mode to login page assets, moved global extensions behind login authentication, and required valid session versions for password-protected accounts.
- Expanded outbound private-address filtering coverage and wired it into the CORS proxy, fixed private-address whitelists being ignored or misapplied when filtering is disabled, in local auto mode, or behind proxies, allowed transparent-proxy Fake-IP ranges and NAT64-mapped public addresses, and skipped local DNS preflight when routing through forward proxies to preserve original hostnames.
- Invalidated existing sessions on other devices after password changes or recovery, bound account reset and recovery codes to account creation time, disabled background sync and cleared pending codes when disabling accounts, switched authentication comparisons to constant time with log-injection filtering, and tightened URL import site matching, avatar validation, and remote extension update checks.
- Bundled built-in frontend scripts, head stylesheets, and static assets for cached reuse, consolidated extension discovery, parallelized extension asset prefetching, deferred legacy selector compatibility assets, collapsed settings drawers, message edit buttons, KaTeX, rare syntax-highlighting grammars, image zoom and cropping scripts, Workbench, TTS providers, Image Studio, and secondary extension runtimes until first use, narrowed global page observers, released World Info entry DOM nodes on drawer close, loaded only the active core locale at startup, and optimized long-chat progressive rendering, off-screen message isolation, and over-budget streaming frame throttling.
- Deferred loading of heavy backend dependencies and low-frequency routes until first use, bundled mobile server code with per-target runtime pruning, moved mobile bootstrap logging to asynchronous writes with V8 compile caching, skipped compression on non-immutable direct loopback responses, and omitted chat metadata from active generation recovery queries.
- Added a cross-platform C++20 native core linked into mobile builds with embedded SQLite, SIMD JSONL chat parsing and search, native PNG, JPEG, and WebP image encoding and decoding with character card chunk handling, native BPE and SentencePiece tokenization, and native S3 sync verification and Git object reads, defaulting fresh mobile installs to SQLite storage.
- Added transparent on-the-fly WebP negotiation and discrete width resizing for static user images and thumbnails with strong ETag validation, added off-screen chat image bitmap hibernation and immediate lightbox image release, and revoked replaced background thumbnail object URLs.
- Derived in-memory budgets for Request Inspector, console log capture, delivery task replay, shared character card caches, JSON and SQLite document caches, idempotency snapshots, ComfyUI object info, and world list metadata from the effective process memory ceiling, merged duplicate backend console log buffers into a single store, and defaulted `requestInspector.byteBudgetBytes` and `performance.memoryCacheCapacity` to `auto`.
- Deferred automatic chat backup loading and serialization until the throttle interval fires, skipped writes identical to the latest backup, raised the default `backups.chat.throttleInterval` to 600000 ms, and stopped chat state updates from triggering full chat backups.
- Optimized drag-and-drop sorting in Quick Reply, Tag Management, and Logit Bias lists with compact drag previews, thin drop indicators, and batched handle initialization.
- Preserved stable chat integrity identifiers across regular message and metadata writes while guarding concurrent edits with targeted patch assertions and per-user file transaction serialization.
- Fixed character-dedicated personas being ignored by World Info filters and binding guards, slash command completion and variable helpers, persona search, message avatar locking, and chat avatar previews, and allowed deleting dedicated personas when their avatar file is missing.
- Hardened message variable operation logs against prototype pollution, fixed nested-path arithmetic and array push or pop macro parsing, and fixed live editing drops and cross-chat overwrites in the per-message variable operations panel.
- Fixed smooth streaming splitting multi-code-unit characters like emoji, duplicating one-shot finish or usage or tool or reasoning metadata, and mis-handling OpenAI Responses streaming events or simultaneous reasoning and text chunks.
- Fixed macros corrupting booleans, objects, large integers, and leading-zero numeric strings as well as <span v-pre>`{{each}}`</span> ignoring scoped variables.
- Fixed solo and group chat switching races, renaming or merging and splitting chats before flushing pending edits or without updating group chat lists, deleting a group member failing to return to the group view, and creating or switching into groups aborting unexpectedly.
- Redacted API keys in active secret summaries, input autocomplete suggestions, and slash command completions while fixing secret slash commands on first write, custom sources, and missing targets.
- Fixed translation, Quick Reply, Character Expressions, Data Bank attachments, and vector retrieval clearing existing content or settings on failure, skipping persistence, or hiding errors, and fixed speech-to-text errors leaving temporary audio files behind and tokenizer failures hanging forever.
- Fixed run-panel live refreshes resetting expanded blocks and scroll positions, extension toggles and updates failing without rollback or error notices, server async startup exiting early, and invalid server config hot-reloads corrupting cached configuration.
- Fixed mobile keyboard resize collapsing chat scroll positions, mobile back gestures failing to close top-layer dialogs and popovers in stack order, and tapping outside the left chat options menu failing to dismiss it.
- Fixed pressing Enter during IME composition confirming inputs prematurely, Escape closing parent modals ahead of inner popovers or code editors, closed dialogs leaving orphaned autocomplete menus, and fallback clipboard copying failing inside native dialogs.
- Fixed hidden and collapsed extension settings panels triggering synchronous DOM refreshes and layout reflows when switching API connections or presets, frame drops when opening the Character Management drawer, and eager Background and Persona thumbnail rendering.
- Fixed redundant startup requests for World Info lists, user avatars, recent chats, and reasoning templates, as well as unintended Quick Reply and settings saves triggered during boot.
- Fixed server crashes when a generation or upstream request is cancelled before the request is sent, WebSocket terminal stream errors being masked as generic network failures, regular chat saves interrupting active reply recovery, multi-turn auto-continues and long tool calls colliding with background reply saving, and generation cancellations racing with request dispatch, retries, or saving.
- Fixed linked images in the run panel and chat interface brightening excessively on touch or hover, pinned sidebars synced from desktop obscuring top-bar panels on mobile or full-width drawer layouts, and side navigation panels overflowing on narrower desktop viewports.
- Fixed newly detected extensions failing to move and the last previously saved extension failing to move down in Hook Order after saving a custom order, generation requests bypassing WebSocket delivery when extensions or scripts intercept startup requests, and diagnostics exports truncating browser frontend logs.
- Fixed severe mobile UI freezes and repeated layout reflows during window resizing, hidden run-panel timers, and active status pill updates, Docker container upgrades retaining stale Git build metadata and reporting outdated commits, and page freezes or browser out-of-memory crashes when loading or saving large settings, chats, or World Info.

### Connections & Models

- Added support for tool results carrying image content across Claude, Gemini, OpenAI Responses, OpenAI-compatible providers, and plain-text tool calling, with image preview rendering in Request Inspector.
- Added native document attachment support for PDF, Office, OpenDocument, RTF, and EPUB files in main chat, sending original files directly across Claude, Gemini, OpenAI Responses, and OpenAI-compatible protocols when Send inline media is enabled.
- Added support for selecting a saved API key per request across backend status, credits, model listing, captioning, media, and search endpoints, rejecting missing or deleted key IDs explicitly.
- Added a dedicated Background auxiliary tab to Connection Profile for managing the global auxiliary model and feature preset in real-time sync with Workbench, and updated TTS attribution, slow-regex AI diagnosis, and Image Generation prompt, studio, and character profile agent tasks to inherit it when their own slots are left empty.
- Unified Connection Profile editing under explicit save across native API controls and Advanced options, adding an unsaved-changes indicator and a confirmation prompt before switching profiles with unsaved edits.
- Redesigned the Connection Profile creation dialog and details view with a structured summary card, collapsible provider-filtered non-default settings, full-height mobile name input, and clean default names.
- Changed the default API to Chat Completion with Custom (OpenAI-compatible) as the default source.
- Separated legacy reverse proxy routing from Base URL routing, preserving existing proxy paths, proxy credentials, and unmigrated connection profiles.
- Unified Base URL overrides and keyless custom endpoint support across cloud Chat Completion, Image Captioning, Image Generation, and vector embedding and rerank providers, removed the discontinued CometAPI provider, removed the fixed timer timeout from embedding requests, and surfaced vector index errors directly while preserving existing indices.
- Lifted official-endpoint model capability and tool-calling restrictions when using custom Base URLs or reverse proxies, removed model-name and metadata gating for inline media, enabled plain-text function calling across all chat completion sources, and added tool-calling support for Perplexity.
- Removed the saved-URL restriction when fetching models from unsaved custom endpoints while skipping server-stored API keys if custom headers already supply authorization, enabled redirect following and unified proxy routing for draft model probes, and fixed server secret read errors clearing client secret state.
- Added a hint under Prompt Post-Processing in the API Connection panel explaining that function calling is decoupled and providing a button that jumps to Enable function calling in the preset panel.
- Added strict DNS validation for dynamically constructed Azure TTS and Chutes upstream subdomains, and masked custom-endpoint API key inputs in Embedding and Rerank connection profiles.
- Added connection profile support for Vertex AI, Azure OpenAI, Workers AI, NanoGPT, MiniMax, SiliconFlow, and Pollinations model and endpoint fields, resetting omitted fields and isolating quiet requests from main-chat stopping strings.
- Isolated extension and preset-override chat completion requests from main-chat Logit Bias caches, tokenizers, tool capability checks, inline media flags, and image compression thresholds while lifting multi-candidate limits on custom endpoints.
- Fixed renaming connection profiles and chat completion presets leaving stale cross-module references and deleting Embedding or Rerank profiles leaving dangling bindings, while retaining missing chat profile or preset names for explicit indicators and errors on deletion.
- Fixed switching connection profiles sending previous credentials or custom headers to the new host, switching Embedding or Rerank sources carrying over old keys, named profile requests losing their assigned secret, failed switches leaving partial settings applied, extension requests skipping retries and macro substitution, and missing or incompatible profile names silently falling back to the main chat connection.
- Fixed Image Captioning vision model list requests for Mistral, xAI, and Moonshot ignoring custom Base URLs, reverse proxies, and per-request saved API keys, as well as Chutes and Workers AI ignoring per-request saved API keys.
- Fixed OpenAI, Google, and Z.AI video generation aborting prematurely or ignoring custom endpoints, forwarded configured custom headers on local text completion backend requests, and stopped client disconnects from aborting Kobold and KoboldCpp text completions.
- Fixed `/model` and manual model selection failing before remote model lists finish loading, added Azure OpenAI support to `/model`, and fixed non-custom chat completion connection tests omitting custom headers or rejecting header-only authentication.
- Fixed secret labels displaying raw API keys or service account keys when key exposure is enabled, and replaced the Embedding and Rerank fetched model suggestion list with a searchable dropdown picker.
- Fixed proxy connections stripping explicit reasoning effort, Bedrock dot-prefixed and newer models falling back to restricted capability defaults, and Claude reasoning summary display flags differing between automatic and explicit effort modes.
- Fixed standalone tool-calling turns dropping native reasoning and replay data, consecutive tool turns collapsing together, prompt budget checks diverging from inserted tool messages, OpenRouter stripping non-Gemini tool signatures, Claude message merging breaking thinking-block ordering or tool-result placement, and plain-text tool calling corrupting multimodal arrays or losing reasoning replay during format retries.
- Unified streaming chain-of-thought extraction across OpenAI-compatible and OpenRouter models alongside cross-protocol reasoning and signature replay, native speaker-prefix block replay, and prompt-hook reconciliation across Claude, Gemini, OpenAI Responses, OpenRouter, and OpenAI-compatible sources.
- Fixed internal reasoning fields leaking to unsupported upstream providers, non-streaming replies dropping reasoning blocks or images across multiple sources, appended assistant prompts retaining stale native reasoning signatures, Google AI and Vertex AI omitting URL encoding for keys and project IDs, OpenRouter fetching model catalogs unnecessarily when prompt caching is off, WebLLM and KoboldCpp batch embeddings duplicating inputs, and Cohere, AI21, Mistral, and OpenAI Responses tool or multimodal conversion issues.

### World Info

- Redesigned character primary and additional, chat, and persona lorebook binding dialogs with searchable selection, inline lorebook creation, role swapping, and missing-book indicators.
- Fixed importing and saving World Info, presets, and chats whose names end with periods, normalized unsupported filename characters in embedded character card lorebooks, and surfaced server error details when saving or importing World Info fails.
- Fixed World Info books with leading or trailing whitespace in their names returning empty reads or leaving stale cache entries after deletion, and fixed World Info books storing duplicate original character-book snapshots on import, read, and save.
- Fixed opening and editing a World Info entry overwriting untouched selective, memo, probability, role, and timed-effect fields, and fixed character filter rules remaining uninitialized when converting embedded character lorebooks or loading World Info in batches.
- Fixed World Info entry UID 0 failing to show activation tracking, fixed settings reloads duplicating listeners or leaving stale snapshot caches, and fixed custom-sort drag handles hiding on narrow screens, wrapping onto a new line, or jumping entries to the top or bottom when clicked.

### Presets

- Updated the Chat Completion preset panel so the preset selector spans a full row with action buttons placed below.
- Updated default preset restoration to overwrite only the preset document atomically while preserving preset states, preset skills, and preset group assignments.
- Updated the built-in plugin-only and agent-director presets to default to a 1,000,000-token context limit and a 65,535-token maximum response length.
- Allowed non-default ports in preset URL imports under unified private-address whitelist checks.
- Fixed dragging a prompt while filtering in Prompt Manager removing unmatched entries and clearing groups, batch edit hiding the search bar or selecting hidden entries across non-contiguous matches or collapsed groups, protected prompts being altered in bulk actions, empty subgroups failing to render, and background refreshes cancelling drag gestures during press-and-hold.
- Fixed presets with leading, trailing, or repeated spaces in their names failing to load, and fixed UI lag when switching presets by eliminating duplicate Prompt Manager renders, synchronous layout reflows, and hidden Regex panel refreshes while optimizing drag initialization and caching SQLite preset reads.
- Fixed active character-bound presets blocking deletion of same-named global presets, exporting character preset contents instead of global presets, reselecting character presets after restoring defaults, losing or miswriting edits during rapid switching, leaving orphaned or storage-incompatible state records, bypassing regex script authorization, and failing to resolve cleanly in `/preset`, preset-linked World Info, background tasks, and extensions.
- Fixed lazy-loaded presets losing slots on rename or issuing repeated synchronous requests, concurrent built-in preset loads aborting sibling callers, KoboldAI and NovelAI preset load failures skipping UI rollback, preset renames migrating regex and skill authorizations before confirmation, and non-OpenAI background preloading desynchronizing preset dropdown values or restoring deleted presets.

### Regex

- Added a live performance warning in the Regex Editor when Alter Chat Display and Alter Outgoing Prompt are checked together on overlapping message types, advising users to rewrite messages directly unless the original text must be preserved, and fixed regex preset change detection missing preset-level script count changes.

### Themes

- Separated theme style files, per-theme layout and typography overrides, and global appearance preferences in User Settings, with read-only built-in theme controls, unified theme style draft saving, and a dedicated Movable UI Panels section.
- Added All, Assistant, and User reading tabs under User Settings → Appearance & Reading → Reading & Appearance for per-role reading font and typography overrides, strengthened chat reading override precedence, and fixed base line height compression when enlarging reading font size.
- Added Manage Fonts under Reading & Appearance for uploading local WOFF2, WOFF, TTF, and OTF font files and importing sanitized online font stylesheets or direct font links with automatic cross-device sync.
- Added a live dual-message reading preview card in Reading & Appearance that updates user and assistant font and typography overrides in real time.

### Request Inspector

- Fixed Request Inspector live updates, abort refreshes, and back navigation resetting list and detail scroll positions, expanded sections, and view states.
- Added explicit request-source attribution for Workbench and extension tasks in Request Inspector with source-aware search filtering.

### Search Tools

- Surfaced an explicit fallback warning in webpage visit results when Jina Reader extraction fails and falls back to direct HTML fetching.
- Removed the hardcoded result-count cap on backend web search endpoints and the default character cap on webpage visits, lifted hardcoded port and hostname blocks in favor of unified private-address whitelist validation while rejecting embedded credentials, fixed search-state load failures clearing World Info, and wired cancellation through search and webpage visit tools.

### Storage & Sync

- Switched SQLite, MySQL, and PostgreSQL storage for chats, settings, and World Info to incremental record storage that reads and writes only changed messages, setting sections, or world entries, with automatic database upgrades and legacy backup restore support.
- Moved deletion and undo for characters, chats, groups, World Info, presets, themes, and Quick Reply sets to server-side atomic operations with short-term trash recovery, extending undo support to group deletion, cleaned-up media files, Quick Reply items, regex scripts and presets, and discarded character-bound presets.
- Consolidated character, chat, World Info, preset, Quick Reply set, and custom theme rename, bulk favorite and duplicate, chat branching and checkpoints, solo-to-group conversion, local avatar and background copy, and bulk attachment deletion into atomic server operations with incremental UI updates.
- Isolated corrupted chats, presets, World Info books, settings, and state records so single unreadable files no longer break listings, search, or silent overwrites, blocked symlink deletion in user image directories, and added permanent-delete confirmation when unreadable items cannot enter Trash.
- Added word-code pairing with attempt lockout, QR code scanning and image import, automatic multi-address probing preferring local physical interfaces over VPN tunnels, optional device names, in-flight pairing cancellation, and camera permissions across desktop and mobile apps for LAN sync.
- Updated LAN sync to activate the managed protocol listener when the main server binds only to loopback and to exempt authenticated direct private-LAN sync and migration traffic from IP and host whitelists.
- Hardened LAN sync pairing against account enumeration and tightened sync token and route scope validation, fixed incoming sync requests overwriting configured domain or reverse-proxy peer addresses with raw socket IPs, fixed sync cache invalidations being dropped during active generation, and fixed unreadable floor-state commit logs being overwritten as empty logs.
- Deduplicated retried write requests and unified read-only storage write blocking, fixing spurious deletion errors caused by mobile browsers automatically retrying requests after returning from the background.
- Fixed severe startup stalls and high server memory usage across filesystem storage modes when loading large settings files, grouped settings, core character fields, and startup resource listings for incremental cache reuse while isolating large extension data, separated preset extension data from core parameters, and added memory-bounded settings caching for SQLite.
- Fixed same-mode database backup and restore ignoring category selections and merge mode, and fixed account reset, settings reset, and fresh database seeding leaving stale database rows or shadowing existing settings.
- Updated Clean-Up to read chats, groups, and settings directly from database storage in a single pass with database orphan chat preview and deletion, scanned legacy preset state files to protect referenced media, and fixed false orphan detection of active images and attachments in database modes.
- Added database-aware storage usage accounting across Storage Inspector, System Overview, and user quotas, removed Storage Inspector traversal timeouts and chat header byte limits while including group chat state files, switched migration snapshots to non-blocking async file copies, tightened pre-migration name-length checks and sync write guards, added `--configPath` without mutating config files in storage CLI scripts, and consolidated group chat import into an atomic server operation.
- Fixed background sync staying bound to the previous storage engine after live migration, deleting users without unregistering sync timers, and closed SQLite engines silently reopening.
- Added CardApp files, skills, image metadata, and filesystem-mode statistics to full backups and cross-mode restores, and fixed cross-mode overwrite restores merging old records or skipping rollback snapshots for file-only selections.
- Fixed synced chats recording truncated timestamps in database modes, synced changes not refreshing Recent Chats, character cards, or skill listings immediately, and initial sync setup skipping post-sync cache refreshes.
- Fixed administrator backup restores and LAN migrations locking and triggering sync on the administrator account instead of the target account, and isolated full account resets from concurrent reads and sync cycles.
- Fixed LAN sync failing to resolve local network interfaces under VPN or virtual tunnel default routes, closing temporary outbound listeners prematurely, and marking unaccepted pending pairings as failed during scheduled sync runs.
- Fixed large user backups and chat exports exhausting renderer memory and crashing the page during in-page buffering, and added an in-progress cancel action for backup downloads.
- Fixed S3 sync status polling and background sync cycles repeatedly re-verifying the entire local sync repository on the main event loop and freezing the interface.
- Redesigned sync conflict resolution to show the current-version card only when a file was edited after the conflict or partially merged, order this device's version first with explicit local, remote, or cloud labels and timestamps, allow full device names to wrap, show the default device name on the Sync page, add source legends to line diffs, and provide bulk selection controls.
- Added three-way keyed conflict merging during sync for Workbench, CardApp Studio, Image Studio, and AI undo state indexes and collections.

### Extension API

- Exposed atomic lifecycle methods for presets, characters, World Info, chats, and themes alongside theme apply, save, and patch methods, font library management, preset state cache invalidation, group management, native popup dialog options, chat branch integrity fields, chat trash and restore lifecycle events, state namespace enumeration across all persistent state scopes, untruncated state API error hints, isolated regex script testing, Workbench agent tool registration, Memory Graph active store reload and vector sync hooks, and selector, tag input, undo toast, and task AI assignment primitives across the frontend extension context layers.

### Server Plugins

- Exposed frozen World Info, presets, themes, settings, groups, font library, short-term trash, and server-side AI virtual filesystem domain APIs on the server plugin host context alongside atomic character, chat, and theme lifecycle operations, preset state enumeration and patching, character export format options, chat branch integrity responses, state namespace enumeration across all scopes, Workbench skill scope support, strict secret resolution helpers, skill inspection, and TypeScript declarations.
- Hardened server plugin Git installation and updates by rejecting hyphen-prefixed repository URLs, enforcing private-address and per-hop redirect checks, disabling symlinks during clones and pulls, and forwarding configured outbound proxies to system Git.

### Client Apps

- Added custom data directory selection on first launch and in-app migration under User Settings → Account → Storage for the Android Full edition, with automatic gallery exclusion, startup recovery prompts, and data preservation across uninstall.
- Exposed the iOS Full edition local data directory in the Files app under On My iPhone/iPad → Luker and over USB file sharing in Finder and Apple Devices, with automatic data migration on upgrade and an Open in Files action under User Settings → Account → Storage.
- Reduced the bottom safe-area inset in the iOS app on portrait phones.
- Fixed Android, iOS, and HarmonyOS system bar colors falling out of sync on custom CSS stylesheet imports, color scheme switches, dynamic styles, and floating input bars, and added independent status bar and bottom area color syncing with stylesheet load tracking in the HarmonyOS app.
- Fixed Android remote and Lite connections showing duplicate status notifications when background keep-alive is enabled, and removed the server URL from Android and HarmonyOS endpoint status notifications.
- Enabled viewport fitting and pinch-to-zoom for popup windows in the Android app, and fixed new-window requests and sign-in popups replacing the main view in the iOS app by opening them in an in-app popup window.
- Fixed file downloads in the iOS app failing on HTTP-authenticated servers, clearing saved HTTP authentication credentials on subsequent requests, opening downloadable attachments in place of the page, saving error responses as files, or overwriting concurrent downloads with identical filenames.
- Strengthened Android background keep-alive during active generations and background tasks with non-intrusive silent audio playback, CPU and Wi-Fi wake locks, persistent renderer priority, and paused background animations.
- Moved Android diagnostics package export onto a background thread with live performance sampling and renderer-exit metadata, hardened Android popup WebViews and iOS main-frame bridge origin checks, fixed backslash URL origin bypasses in Android and HarmonyOS external link checks alongside HarmonyOS runtime update bundle cleanup and validation, and restricted desktop data directory migration cleanup to Luker-managed entries.

</details>

### New Contributors

* @Sylfloria made their first contribution in https://github.com/funnycups/Luker/commit/60c5a9e32
* @wasdwx made their first contribution in https://github.com/funnycups/Luker/pull/120

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.11.0-beta.1...v2.11.0-beta.2

## v2.11.0-beta.1 (2026-12-15)

- **Modular Workbench & Easy Onboarding**: Extracted Workbench into a toggleable built-in extension with Easy and Expert modes, first-launch onboarding, Quick Setup, Feature quick controls across Orchestration, Memory Graph, Web Search, and Image Generation, and Q&A Proposed changes cards.
- **Config Management, Preset Packs & Built-In Presets**: Added the API & Presets page with inline connection editing, the Feature presets library, transactional Config snapshot backups, sanitized Preset Packs, read-only built-in presets, and collapsible preset groups.
- **Client Apps & Lite Editions**: Launched remote-only Lite editions for Android, iOS, and HarmonyOS alongside iOS Lock Screen and Dynamic Island Live Activities, iPad multi-size window support, desktop context menus, and unified diagnostics capture.
- **Connection, Media & UI Reliability**: Simplified Connection Profile dialogs and fixed stale parameters on switch, dropped media attachments, Gemini web search with function calling errors, mobile keyboard reflow lag, out-of-bounds floating windows, and blocking preset loads.
- **Orchestration & Memory Graph Integration**: Added quick tier switching with automatic background task handoff between Orchestrator and Memory Graph and fixed director preset interference, loop replay loss, and plain-text tool injection.

<details>
<summary>Detailed changes</summary>

### Documentation

- Added the [Preset Pack Protocol](/development/extension-api/preset-pack-spec) reference and updated the [Workbench](/advanced/workbench/) guide and [Workbench API](/development/extension-api/workbench) reference for declarative extension settings, Easy mode Quick Setup, first-launch onboarding, Q&A staged modification proposals, the API & Presets page, Preset Packs, Config snapshot backups, Connection Manager APIs, and orchestration handoff hooks.
- Added the [Themes](/core/settings/themes) guide and [Theme Authoring Guide](/development/themes) covering built-in themes, declarative palettes, per-theme font and reading typography overrides, Custom CSS drafts, and theme management APIs.
- Updated the [Getting Started](/getting-started/quick-start), [Android App](/getting-started/clients/android), [iOS](/getting-started/clients/ios), [HarmonyOS App](/getting-started/clients/harmonyos), and [User Settings Additions](/core/settings/user-settings) guides for Full and Lite client editions, in-app server address configuration, iPad multi-size windows, and iOS Lock Screen and Dynamic Island Live Activities.
- Updated the [LAN Sync](/operations/sync/lan-sync) guide with automatic LAN protocol listening, network interface priority, and pairing troubleshooting.
- Updated the [Presets & Prompts](/development/extension-api/presets-and-prompts), [Generation](/development/extension-api/generation), [Message Takeover](/development/extension-api/message-takeover), [Plugin Integration](/development/extension-api/plugin-integration), [Iteration Library](/development/extension-api/iteration-studio), [UI & Popups](/development/extension-api/ui-and-popups), and [Character Card Developer Guide](/development/card-developers) references for built-in presets, preset groups, per-generation preset overrides, single-turn tool-calling primitives, task model resolution, frontend log snapshots, and theme APIs.

### Workbench

- Extracted Workbench into a toggleable built-in extension with a dedicated Extension settings page and inline status summaries, falling back to full settings in Extensions panel drawers and standalone workspace popups when disabled.
- Added the Preset Packs manager across Quick Setup, Overview, Settings, and Memory Graph, Multi-Agent Orchestrator, Web Search, and Image Generation settings for exporting, validating, saving, and applying sanitized full-bundle or single-module packs with scoped custom feature presets, collision-safe preset renaming, automatic stripping of credentials, local bindings, and executable custom tools, and atomic rollback on failure.
- Added Config snapshot backups on the Change history page supporting manual checkpoints, automatic deduplicated pre-change snapshots, sanitized JSON export and import, and transactional in-place restore that preserves local API keys, endpoints, and connection profiles.
- Added Easy and Expert interface modes with non-destructive switching from the Workbench title bar, Quick Setup, Overview, and Settings, preserving custom setups under a Custom configuration status badge and defaulting the quick entry to the top bar icon.
- Added the Choose a starter setup startup onboarding prompt for unconfigured accounts and preserved Easy mode across page reloads when deferring initial setup.
- Added the Quick Setup workspace in Easy mode with live setup health checks, one-click Enable function calling, transactional Scenario setups with automatic rollback on failure, declaration-driven Feature quick controls, focused detailed-settings navigation, Restore recommended setup, and durable cross-reload undo in Change history.
- Added approval-based Proposed changes cards in Q&A covering scenario setups, feature quick tiers and tag filters, chat completion parameters, model and preset slots, and toggling regex scripts, world book entries, activation keywords, and preset prompt entries, committing selected edits transactionally with durable inline and Change history undo.
- Added the API & Presets page to Workbench for assigning the main chat connection, global auxiliary model, global auxiliary feature preset, and per-feature model and preset overrides.
- Added inline connection creation and editing on the Workbench API & Presets page with type filtering, cancellable draft model list probing, collapsible advanced options for plain-text function calling, rate limiting, retries, timeouts, and network proxies, and automatic synchronization of referencing extension and Workbench slots when renaming or deleting connections.
- Added the Feature presets library to Workbench for viewing and copying built-in presets, deriving feature presets from existing presets, uploading local JSON preset files, and importing presets from remote URLs or GitHub file links with connection credentials stripped.
- Fixed hidden Run panel overlays, Workbench surfaces, and collapsed pills repeatedly recalculating viewport layout when dismissing the mobile software keyboard.
- Fixed floating Workbench and Run panel windows and collapsed pills moving out of bounds across orientation changes and screen-width breakpoint transitions, cancelling active drag and resize gestures when the viewport crosses the mobile threshold.

### Connections & Models

- Simplified Connection Profile creation and rename dialogs by removing per-field exclusion checkboxes and clarified toolbar button tooltips.
- Fixed profile switches and isolated profile requests retaining stale Additional Parameters or failing to apply isolated defaults for plain-text function calling, prompt caching, OpenRouter routing, and prompt post-processing.
- Fixed creating, updating, renaming, deleting, and restoring connection profiles reporting success before changes were persisted, and restored removed profiles without showing an undo prompt when bulk deletion fails to save.
- Fixed attached media being silently dropped across compatible channels, custom proxies, special-character file paths, and multimodal prompt merging, and added warnings when attachments are skipped or fail to load.
- Fixed AI Studio requests combining web search with function calling failing on Gemini 3 and Gemini 4 models.

### Client Apps

- Added iOS 16.2+ Lock Screen and Dynamic Island Live Activities showing character name, elapsed time, character count, live preview, and completion, stopped, or failure status during generation alongside silent background audio that mixes with other media playback.
- Added iPad and multi-size window support to the iOS app across portrait and landscape rotations, non-fullscreen multitasking windows, and anchored iPad share sheets, and automatically reloaded the active endpoint on foreground resume when WebKit terminates a backgrounded web content process.
- Added Lite editions for Android, iOS, and HarmonyOS that omit the built-in local server to connect exclusively to remote Luker servers, including first-launch server setup, side-by-side installation with Full editions, and flavor-matched APK updates in the Update Center.
- Added a Server Address button under User Settings → UI Theme across the Android, HarmonyOS, and iOS apps alongside an iOS Home Screen quick action and hardware keyboard shortcuts for configuring or switching the connected Luker server.
- Fixed iOS status bar and bottom area colors falling out of sync when custom CSS imports external stylesheets or switches color schemes.
- Added right-click context menus in the desktop app for copying and saving images, saving audio and video, copying media and link addresses, opening links in the browser, editing input fields, and copying selected text.
- Unified memory snapshot and performance trace capture in the Android and HarmonyOS apps across both local and custom endpoints, switching HarmonyOS to native capture with full trace details.
- Enabled Safari Web Inspector debugging in the iOS app and included MetricKit hang, CPU, disk, and launch diagnostics alongside performance metrics in iOS diagnostics bundles.
- Fixed the built-in local server becoming unreachable in the iOS app after resuming from background suspension.
- Fixed iOS diagnostics bundles dropping recent system log entries due to resource loading log volume.
- Fixed performance recording in the Android app failing to prompt for file saving after page navigation or when backgrounded while stopping a capture.

### Multi-Agent Orchestrator

- Added the Orchestration control to Workbench Feature quick controls with light guide, standard director, and memory-integrated director tiers, automatic handoff and release of standalone Memory Graph background tasks in the memory-integrated tier, and one-click Hand off to Orchestration conflict alerts when custom director profiles run memory subagents alongside active Memory Graph auto-tasks.
- Fixed director mode switching the active global preset during prompt assembly and fixed same-chat refreshes aborting active orchestration runs.
- Fixed loop mode dropping provider-native replay fields across tool-calling rounds.
- Fixed cancelling the close-note prompt still closing the note in the orchestration notes panel.

### Memory Graph

- Added the Memory Graph control to Workbench Feature quick controls with Thrifty, Balanced, Fine, and Managed by orchestration states, Tag filter options, and Ignore tags quick actions.
- Fixed plain-text function calling injecting tool definitions inside the dialogue input block during Memory Graph extraction and recall.

### Search Tools

- Added the Web Search control to Workbench Feature quick controls with free keyless and API key search tiers plus inline setup prompts when API keys or SearXNG instance URLs are missing.

### Image Generation

- Added the AI Illustration control to Workbench Feature quick controls with Manual studio and Auto illustrate tiers, an Open Drawing Studio shortcut, and one-click conflict resolution when legacy image triggers remain active.

### Presets

- Fixed preset-scoped regex scripts from character-bound and auto-selected presets not taking effect on initial message rendering when opening an existing chat.
- Added collapsible multi-level preset groups and search across plugin, popup, Workbench, Multi-Agent Orchestrator, and Memory Graph preset selectors.
- Fixed preset group headers leaking into preset lists, stale group markup remaining after deleting the last group, card-bound presets colliding with grouped global presets, and primary preset search skipping presets inside collapsed groups.
- Added read-only built-in presets plugin-only and agent-director loaded on demand as the default selection across plugin, AI iteration, and Multi-Agent Orchestrator director mode preset selectors, alongside an option to follow the active main preset.
- Added a read-only built-in preset viewer to inspect full parameters and prompt entries, save editable copies to the preset library, and open built-in presets as comparison references in Preset AI iteration.
- Fixed console logging and context enumeration triggering synchronous loading of all unselected presets and stalling the page.
- Fixed same-chat refreshes re-triggering character-bound preset switches and reverting manual preset selections.

### World Info

- Moved active World Info preloading on chat switch to the background.
- Fixed World Info entry sizing and editor opening hanging indefinitely when triggered while the page is backgrounded.

### Themes

- Supported same-name user and built-in theme coexistence, switched theme Custom CSS edits to explicit local drafts with cross-device conflict prompts, and fixed importing partial community themes inheriting default fields or retaining internal metadata.
- Moved the declarative theme palette switcher under User Settings → UI Theme and synchronized per-theme palette selections across devices with user settings.
- Added per-theme Interface Font, Reading Font, and Reading Typography overrides under User Settings → UI Theme → Reading & Appearance.
- Upgraded the UI Theme selector with search, inline single deletion without switching themes, multi-select bulk deletion with undo, and bulk ZIP export for user themes.

### Notifications

- Fixed custom theme container or card width overrides collapsing, stretching, or failing to apply to docked notifications.
- Optimized notification dismissal to skip top-bar layout measurements when fading out or clearing the final notification.

### Storage & Sync

- Added a demand-driven, protocol-only managed LAN listener for pairing, LAN sync, and one-time LAN migration when LAN web listening is off, surfacing active endpoints in the interface and shutting down automatically when no paired LAN device, pairing link, or migration link remains.
- Fixed LAN pairing acceptance treating retryable network, firewall, IP whitelist, and self-loopback failures as expired pairing codes and clearing the pasted link.
- Fixed LAN interface candidate selection ranking virtual tunnel, VPN, proxy, and cellular interfaces ahead of physical LAN and hotspot interfaces.
- Fixed HTTP 403 IP whitelist rejections during LAN pairing health checks and reverse callbacks being misreported as an outdated peer protocol version or an unreachable callback.
- Fixed LAN migration offers omitting reachable LAN interface candidates and fixed archive downloads routing through global HTTP proxies, rejecting carrier-grade NAT overlay addresses, or leaving incomplete archive streams open on client disconnect.
- Fixed overwrite-mode backup restore failing on bind-mounted, read-only-parent, or symlinked target directories.
- Tightened outbound network address and DNS validation across remote sync, remote preset URL imports, and draft model list probing to reject reserved, multicast, transition-tunnel, scoped IPv6, and local-domain targets.

### Platform

- Added independent startup onboarding prompts for Generation Complete Notification, per-device notification permission authorization when notifications are already enabled, and per-platform Background keep-alive on mobile.
- Unified the config.yaml editor, announcement Markdown editor, theme custom CSS editor, inline skill editor, Multi-Agent Orchestrator custom tool editor, Memory Graph raw JSON editor, and CardApp Studio onto a shared CodeMirror 6 editor with syntax highlighting, search and replace, folding, and theme synchronization.
- Isolated Impersonate onto the Chat Completion task pipeline with built-in plugin-only as the default preset and global connection profile, preset, and prompt settings in User Settings and the options menu.
- Moved tool-call parameter schema validation into per-call execution across Workbench, Multi-Agent Orchestrator, Memory Graph, Search Tools, Image Generation, CardApp Studio, TTS, and chat tool calling, and fixed JSON Schema combinator validation skipping sibling properties.
- Removed the branch restriction on Git updates and resolved the target remote and local branch dynamically.
- Fixed floor-bound state writes such as Memory Graph updates failing validation when switched replies or deleted messages left higher-floor entries at the log tail.
- Fixed full-screen and bottom-anchored overlays collapsing or shifting off-screen on mobile and narrow viewports.
- Fixed mobile chat input losing focus during hardware or Tab keyboard navigation and fixed tapping Quick Reply or composer action buttons dismissing the software keyboard while the chat input is focused.
- Fixed version details and Update Channel controls overflowing the User Settings header on mobile and narrow screens.
- Fixed chat reloads, metadata-only updates, and cross-turn generation state causing empty chat overwrites, premature generation acknowledgements, or redundant full saves.
- Fixed streaming tool-call replies, retries, and server-persisted responses hanging or losing sync after mobile backgrounding, stalled handshakes, or transient disconnects.
- Fixed temporary reference image previews, Character Archive profile saves, and temporary media session cleanup failing when configured with a relative data directory.
- Fixed message code blocks with long lines or omitted language tags freezing rendering and spiking memory on iOS and Safari.
- Hid JS Self-Profiling menu items in browsers that do not support the JS Self-Profiling API.
- Fixed concurrent first-time isolated task prompt captures occasionally failing due to racing dynamic module loads.
- Fixed the first settings save after page load triggering a full upload instead of an incremental patch.
- Fixed request compression configuration in config.yaml not taking effect when saving large settings or chats.
- Optimized frontend console log serialization by deduplicating shared references, summarizing host and binary objects, and exiting early when reaching the buffer budget.
- Optimized chat saves to reuse detached chat snapshots and avoid redundant full-history clones.
- Optimized solo character chat loading to fetch full character data and chat history in parallel.

### Extension API

- Replaced `Luker.getContext().workbench` with `Luker.getContext().getExtensionApi('workbench')`, adding declarative `registerSettings` including `settingsApiVersion`, `getSettingsDefs`, `getSettingsDef`, `quickTiers`, and `hooks` for `aiSlots`, `backup`, `presetPack`, and `wasConfiguredAtStartup`, page targets `'plugins'`, `'api'`, and `'simple'`, plus `getUiMode`, `setUiMode`, `onUiModeChange`, `advancedOnly`, `openPresetPackModal`, `collapse`, `notify`, `getEntryMode`, `setEntryMode`, and `getAiAssignment`.
- Added `getExtensionApi('connection-manager')` exposing `getState`, `openPlugDrawer`, `getQuickProviderCatalog`, `selectMainProfile`, `setAuxiliaryConfig`, `createQuickProfile`, `updateQuickProfile`, `deleteProfile`, and `listModelsForDraft`.
- Added `isManagedByOrchestration`, `setManagedByOrchestration`, and `getAutoTaskState` on `getExtensionApi('memory-graph')`.
- Added `presets.builtins`, `presets.getGroups`, and `eventTypes.PRESET_GROUPS_CHANGED` on `Luker.getContext`, alongside read-only `ctx.builtinPresets` and `ctx.listPresetGroups` on the CardApp API.
- Added stateless single-turn tool-calling primitives `requestToolTurn`, `executeToolTurn`, `buildAssistantTurnMessage`, and `validateToolCall` on `iterationLibrary.runner`, and deprecated `requestToolCallsWithRetry`.
- Added per-generation read-only Chat Completion preset overrides via `llmPresetName` and `llmPresetOverride` on `Generate`, `generateQuietPrompt`, `sendOpenAIRequest`, and `GENERATION_AFTER_COMMANDS` parameters.
- Added `resolveTaskAi`, `getFrontendLogsSnapshot`, `getLastItemizedPromptParams`, `wasFirstRunAtBoot`, `registerStartupOnboardingPrompt`, `completeOnboardingPrompt`, `themes.list`, `themes.getActive`, and `themes.delete` on `Luker.getContext`.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.10.0...v2.11.0-beta.1

## v2.10.0 (2026-12-01)

- **Unified Update Channels & System Proxy Forwarding**: Unified stable, beta, and dev update channels with in-app release notes across web, Docker, desktop, and mobile, added desktop install and data directory setup, and forwarded host system proxies across platforms.
- **Performance & Memory Efficiency**: Migrated to lightweight on-demand tokenizers across server and browser, optimized character cards, large World Info, Prompt Manager, settings saves, macro lexing, S3 sync, and bounded caches, and trimmed mobile bundle sizes.
- **Connection, Streaming & Tool-Calling Fixes**: Added ultra-high reasoning effort for Google AI Studio and Vertex AI and fixed streaming truncation, thought signatures, stale native blocks, and structured JSON parsing across Claude, Gemini, and Cohere.
- **Themes, Visuals & Notifications**: Added a dark-adaptive Luker logo, set Lens with automatic color scheme as the default theme, refined auto-expanding input and toast countdown bars, and upgraded the chat illustration lightbox.
- **Regex Diagnostics, Memory Graph & Extensions**: Added in-place AI diagnosis with sandbox testing for slow regexes, enabled multi-turn tool continuation in Memory Graph, and fixed hidden-floor state drift plus Git and non-Git extension update handling.
- **Storage, Clean-Up & Secret Hardening**: Added keep-latest and cap-based backup clean-up actions and fixed leftover database files, concurrent chat overwrites, lost extension Git metadata on restore, and secret leakage in logs.
- **Server Plugin Host API**: Introduced a typed host context API for server plugins covering users, chats, character cards, storage, and secrets.

<details>
<summary>Detailed changes</summary>

### Documentation

- Updated the [Server Plugin Development](/development/server-plugin) guide with the typed host context API reference, TypeScript declarations, and worked examples.

### Connections & Models

- Fixed unsupported request parameters, reasoning effort mappings, and context limits across chat completion providers and OpenAI-compatible proxies, and added the Extra high reasoning effort option for Google AI Studio and Vertex AI.
- Fixed Smooth Streaming dropping text or reasoning on Claude, dropping trailing frames or splitting thought signatures on Gemini, and dropping reasoning on Cohere.
- Fixed trailing assistant turns converted to user messages retaining assistant-only blocks on Claude or thought signatures on Gemini, and fixed edited messages and swipes retaining stale native protocol blocks.
- Fixed Cohere non-streaming tool plans leaking into visible replies, fixed parsing Gemini underscore-formatted thought signatures and inline images, fixed Gemini 2.0 image output including omitting unsupported system instructions in image mode, and fixed Gemini tool, web search, and Request inline images option conflicts after extension hooks or preset overrides.
- Fixed streaming parsers ignoring named server-sent events, fixed chat completion error handling missing plain-text error details or HTTP 200 error responses, and fixed streaming state retaining cleared tool calls or protocol fields and omitting tool signatures.
- Fixed leading thinking blocks breaking structured JSON output parsing, and fixed plain-text function calling and response metadata correlation failing when third-party extensions wrap HTTP responses.
- Fixed background generation requests overwriting the global response length setting during concurrent generations and added per-request abort signal support.
- Optimized Gemini streaming state updates and saved returned inline images as disk references in chat history.
- Fixed server generation jobs retaining acknowledged streaming and image buffers in memory.

### Image Generation

- Upgraded the AI Illustration click popup into an image viewer with zoom and previous/next navigation across chat illustrations, keeping the current image prompt and action buttons below.
- Changed ComfyUI sampler, model, scheduler, VAE, and LoRA listing requests to query only the required node definitions and abort upstream requests when the client disconnects.
- Removed the Default prompt style option from AI Illustration presets and moved Tag style and Natural language style selection to a dialog when resetting prompts or creating a preset without existing prompt templates.
- Added automatic expiration cleanup and memory limits for cached ComfyUI node schemas and enabled lazy image loading and async decoding across Image Studio, Character Archive, and Run Traces.
- Optimized NovelAI character reference image resizing with direct bilinear sampling to avoid redundant full-image copies and reduce memory allocation.

### Workbench

- Fixed Workbench Q&A requests failing on Gemini models due to an empty string option in an optional tool parameter enum.
- Fixed stacked pending drafts in Workbench AI iteration retaining stale target details after applying or discarding an earlier draft, and fixed opening a character card replacement preview prematurely rolling back or aborting auto-send.
- Fixed Workbench Q&A and AI iteration message lists jumping to the bottom after scrolling up during refreshes, fixed background refreshes resetting mobile navigation rail scroll position, and fixed mobile top bar rendering glitches and scroll bleed.
- Paused background refreshes and polling timers while Workbench and its Multi-Agent Orchestrator view are collapsed, and released GPU compositing layers when the Run panel is closed.

### Request Inspector

- Reduced Request Inspector list payload to metadata summaries with server-side full-text search, instant popup loading, and live updates while the list is open.
- Fixed low-contrast Request Inspector status and role badges on light themes by adapting badge colors to the active theme.
- Fixed Request Inspector retaining cached list and detail data after closing the panel and omitting embedding results and failed or aborted requests from memory budget eviction.

### Storage & Sync

- Added keep-latest pruning for native chat and settings backups in Clean-Up and the chat backups list, alongside an immediate cleanup action in Backup Settings to apply retention limits to existing backup files.
- Fixed database storage backends creating leftover chat sync files and empty chat directories on disk, and rejected optimistic-concurrency chat saves when stored integrity metadata is missing.
- Hardened chat search, rename, and message patch input validation and prevented concurrent message appends or metadata patches without integrity tokens from overwriting each other.
- Fixed user backup exports and restores, cross-storage restores, and global extension archive imports dropping Git metadata from third-party extensions, preserving sanitized extension Git metadata instead.
- Reduced S3 Sync memory usage by validating pack files one at a time without retaining full pack contents and loading the S3 client library on demand.
- Enforced memory limits on filesystem JSON and world book list caches, switched SQLite world book listing to database-side JSON field projection without retaining world books in memory, and cleared inactive chat integrity snapshots when switching chats.

### Multi-Agent Orchestrator

- Fixed applying character-override edits overwriting prior overrides or leaving newly created overrides inactive when an invalid preset reference exists, and fixed the English Injection position help tooltip showing placeholder text.
- Fixed previous orchestration results failing to load when prompt regexes rewrite messages or earlier turns are hidden and historical snapshots overwriting each other, migrating existing orchestration records to stable message positions.

### Memory Graph

- Added multi-turn tool continuation for memory extraction with a configurable Max follow-up rounds per extraction setting, returning partial reasoning and tool results to the model until extraction completes while retrying immediately when no tools are called.
- Fixed nested code fences in the default Extraction Template and duplicate outer retries after extraction tool retries are exhausted.
- Fixed duplicate node fields and Memory Graph's own world book entries being included in recall and extraction requests.
- Fixed the English Injection position help tooltip showing placeholder text.
- Fixed Memory Graph loading snapshots while disabled and retaining inactive chat caches in memory after switching chats.
- Fixed hiding earlier chat turns causing recall cache drift, swipe retries losing cached recall state, and inaccurate affected-range calculation on message deletion.

### Search Tools

- Fixed hiding earlier chat turns causing search-agent bindings to drift, manual entry edits to fail to save, and cached reuse checks to miss.

### Character Cards

- Optimized reading, opening, and saving large PNG character cards by eliminating redundant metadata parsing, duplicate reads, and unnecessary image re-encoding.
- Optimized opening character cards by projecting compatibility fields locally on the client, loading card fields and chat statistics in parallel without invalidating field caches on chat updates, and standardizing remaining core and built-in extension card reads and writes on V2 fields.
- Streamlined character card replacement and renaming by batch-updating past chats on the server, eliminating duplicate chat reloads and spurious import prompts during replacement, migrating character-scoped regexes, skills, and alert flags on rename, and reviewing changed embedded orchestrator custom tools on replacement.
- Fixed renaming a character card overwriting a sibling card whose name differs only by leading or trailing whitespace, fixed card renames leaving old thumbnails or stale cached entries, fixed card deletions retaining in-memory character caches, and fixed disk cache verification failing to prune stale cached entries.
- Fixed Gradio JSON character imports dropping the character chat name, fixed BYAF imports writing orphan chat or background files for empty filenames, and rejected blank or dot-segment character names when creating or importing character cards.
- Fixed creating or importing a character card with the same name as a deleted card adopting orphaned chats on database storage backends, fixed single-character lookups missing chat statistics, and escaped character names in notifications while stripping HTML tags from generated default chat names.
- Fixed character cards with uppercase `.PNG` filenames mismatching chat directories across chat history, server generation, Clean-Up, and character stats, and fixed V2 PNG character cards failing validation when merging an embedded world book without extension metadata.
- Fixed server character resource view caching bypassing the Android memory guard and undercounting cached field and directory representations.

### World Info

- Optimized World Info scanning, plain-text macro evaluation, incremental token budget counting, cache loading and saving, and server-side list and response caching for large world books.
- Optimized World Info keyword search with per-entry normalized field caching, added pagination to keyword dropdown menus, and paused rendering of off-screen collapsed entries.
- Optimized World Info editor opening and scrolling performance for large page sizes on desktop and mobile.

### Presets

- Optimized Prompt Manager drawer opening performance with collapsed prompt groups by skipping hidden rows during drag setup.
- Coalesced overlapping Prompt Manager token-count dry runs and deferred background recalculations while the panel is hidden.
- Fixed dragging a prompt into a nested prompt group failing to reveal hidden sub-groups or collapsing the parent group again after drop.
- Fixed non-OpenAI preset switching completing before deferred preset loading finishes, and fixed unselected reasoning templates returning incomplete placeholder entries.
- Fixed preset extension writes failing on reactive values or deferred settings saves, and fixed card-bound presets shadowing same-named global presets for other characters or missing name-based runtime refreshes.
- Fixed character-bound preset confirmation dialogs and notifications rendering unescaped character and preset names.
- Stopped preloading unselected presets in the background after startup and API switches, loading them only when accessed.

### Regex

- Added inline AI diagnosis and sandbox verification inside the slow-regex warning dialog and regex editor, supporting background output comparison, disabled backup copies on apply, and copy-only suggestions for read-only plugin scripts.
- Fixed third-party scripts losing live reference compatibility with regex script lists, fixed character-scoped regex actions failing after character card reloads, and fixed bulk regex moves reversing script order in the destination scope.

### Themes

- Added dark-mode adaptive Luker logos across web pages, browser tabs, Windows system tray, and desktop, iOS, Android, and HarmonyOS app icons.
- Refined long-draft input bar expansion with smooth transitions, floating rounded styling in the Lens theme on desktop, improved spacing across built-in themes, and staying expanded until the draft is cleared.
- Set the built-in Lens theme as the default theme for new setups and set its default palette mode to Auto to follow the system color scheme.
- Fixed detached notifications and minimized capsules shifting out of viewport when opening a modal dialog in the Lens theme.

### Notifications

- Enabled countdown progress bars by default on auto-dismissing notifications with theme-adaptive colors, semantic accent bars in the built-in Lens theme, compositor-driven scale animation, and batched stacked layout updates.
- Fixed detached auto-dismissing notifications remaining on screen after a cancelled drag.

### Character Editor Assistant

- Fixed CardApp Studio AI tools failing after a character card refresh.

### Skills

- Fixed corrupt or incomplete skill directories blocking skill replacement and import previews.

### Server Plugins

- Added a typed host context API for server plugins exposing host metadata, configuration, event hooks, user lookup, chat and character services, sync-gated storage, per-user plugin state, secrets, skills, and cleanup hooks.
- Fixed server plugin routes bypassing the shared storage error handler and fixed a failing plugin exit hook aborting cleanup for remaining plugins.

### Third-Party Extensions

- Fixed extension script and stylesheet loading colliding or hanging on duplicate extension names and fixed manifest loading-order sorting when loading order is omitted.
- Fixed the built-in Git client failing or hanging on HTTP redirects that drop POST bodies and transient network errors when installing or updating extensions and plugins.
- Fixed non-Git third-party extensions failing during update checks, branch switching, and automatic updates by marking their status and skipping them with a summary notice, and surfaced redacted error details when extension Git operations fail.

### Client Apps

- Updated the Windows desktop installer to allow choosing the installation directory and added a first-launch data directory selector across Windows, macOS, and Linux.
- Added automatic system proxy forwarding across desktop, Android, iOS, and HarmonyOS for the embedded backend, desktop update downloads, and Git operations, alongside command-line and environment variable proxy configuration when explicit global proxy settings are disabled.
- Fixed Android removing local performance traces after saving and exceeding the retained trace limit, and streamed trace capture batches directly to disk to reduce memory pressure.
- Pruned duplicate tiktoken encoder files and full WASM bundles from packaged Android, iOS, and HarmonyOS runtimes to reduce app size.

### Platform

- Unified update notifications and channel selection across Node, Docker, desktop, Android, iOS, and HarmonyOS in a single modal supporting Release, Pre-release, and Dev channels, exact tag checkouts for git deployments, channel-aware update scripts, inline release notes and progress views, and manual checks in User Settings, replacing the previous pre-release checkbox.
- Fixed slow or failing extensions blocking World Info entry display, character world book navigation, and other core interface bindings during startup, and isolated startup task failures with error notifications.
- Added structured startup state snapshots to web, desktop, Android, iOS, and HarmonyOS diagnostics exports with persistent on-disk storage on mobile apps, and fixed Android console object logs collapsing into plain object placeholders.
- Fixed server logs, Request Inspector, client error messages, image generation debug logs, and diagnostics exports exposing plaintext API keys and proxy credentials.
- Fixed the segmented switcher and System Overview row failing to render in the mobile Account window under User management.
- Fixed pressing Enter on action-only custom dialog buttons closing the popup instead of invoking the button action.
- Added on-demand backend memory snapshot capture in the debug menu across web, desktop, Android, iOS, and HarmonyOS, and included backend diagnostic reports and process memory telemetry in Android and iOS diagnostics exports.
- Enforced a byte budget on browser debug log capture and stopped dumping full prompt arrays to the console when inspecting itemized prompts.
- Migrated server and browser tiktoken workers to lite WASM with on-demand per-encoding data and shared instances, added batched client worker token counting and local OpenAI and GPT-2 plain-text counting, fixed counting failures on literal special token markers, and loaded only runtime-compatible image codecs.
- Optimized settings saves, extension field writes, long chat patch generation, and Workbench undo by hashing large patch test values and avoiding redundant full-document clones and serializations.
- Optimized macro lexing by coalescing consecutive non-delimiter text runs and fixed stack overflows when evaluating very long macro variable values.
- Replaced inline-style CSS parent selectors with explicit state hooks to reduce interface style recalculation overhead.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.9.0...v2.10.0

## v2.9.0 (2026-11-28)

- **New Workbench & Shared Run Panel**: Launched the floating Workbench window with read-only Q&A, unified AI iteration workspaces, live behavior summaries, and a shared Run panel while embedding Multi-Agent Orchestrator and Memory Graph management.
- **AI Illustration & Image Studio**: Added automatic and manual chat illustrations, freeform Image Studio, a global character library, cross-backend reference images, and ComfyUI workflow AI iteration while removing ComfyUI timeouts.
- **Native Clients & Unified Account Center**: Launched native iOS, HarmonyOS, and desktop apps alongside encrypted S3 Sync, global state storage, a unified Account window, npm CLI distribution, and SillyTavern 1.19.1 alignment.
- **Connections, Models & Streaming Tool Previews**: Added support for new flagship models, decoupled reasoning effort from thought visibility, unified plain-text function calling on the server, and added live streaming tool-argument previews, Claude server-tool auto-continue, and additional search providers.
- **Memory Graph & Request Inspector Overhaul**: Consolidated Memory Graph compression into a single summary tier with redesigned extraction cadence and concurrent mode, and upgraded Request Inspector with strict protocol parsing, plain-text tool diagnostics, abort controls, and image previews.
- **Themes, Notifications, Keep-Alive & Startup Speed**: Added declarative theme palettes with Lens, a stackable notification engine, Picture-in-Picture keep-alive, and a post-update modal while accelerating startup via ETag caching and deferred loading.
- **Reliability & Security Hardening**: Resolved data consistency and security bugs across backups, SQL and LAN sync, group chats, character replacement, World Info, presets, skills, regexes, and third-party extensions while blocking oversized unauthenticated payloads.

<details>
<summary>Detailed changes</summary>

### Documentation

- Added the [Workbench guide](/advanced/workbench/), [Image Generation & AI Illustration guide](/extensions/image-generation), [Server Plugins guide](/getting-started/deployment/server-plugins), [iOS guide](/getting-started/clients/ios), [HarmonyOS guide](/getting-started/clients/harmonyos), [Desktop app guide](/getting-started/clients/desktop), [S3 Sync guide](/operations/sync/s3-sync), [Workbench API reference](/development/extension-api/workbench), [Image Generation API reference](/development/extension-api/image-generation), and [Run Panel API reference](/development/extension-api/run-panel).
- Updated the Getting Started, Memory Graph, Multi-Agent Orchestrator, Search Tools, Completion Preset Assistant, Character Editor Assistant, Skills, State System, and Iteration Library guides to match current installation methods, entry points, tools, and interfaces, and removed descriptions of unimplemented APIs and features.

### Workbench

- Added a draggable, resizable floating Workbench window across desktop and mobile with prompt token breakdown, local configuration suggestions, read-only AI Q&A backed by diagnostics and built-in Luker documentation lookup, and per-session conversation management.
- Unified AI iteration for Memory graph config, Memory graph content, Multi-Agent Orchestrator, Image Generation, chat completion presets, character cards, and world books inside Workbench, with live zoomable diffs, lossless image attachments, persistent drafts across reloads, Change history undo, example preset import and derivation, and global unsaved-changes indicators.
- Added a shared draggable Run panel that adapts automatically between desktop sidebar and drawer modes to track live orchestration, pre-request search, and image generation runs with inline illustration previews.
- Added live behavioral summary cards with bidirectional control highlighting, click-to-focus navigation, dormant-field dimming, and inline configuration conflict warnings across built-in extension and Workbench settings panels.
- Added visible stored defaults and individual reset controls to extension prompt settings, and removed retired Completion Preset Assistant AI connection and preset overrides.
- Fixed rolling back or regenerating an AI iteration step running its approved skill and custom tool changes a second time, and fixed approving a skill rewrite or deletion overwriting later external changes.
- Fixed pending AI iteration changes failing to apply after a page reload or server restart, fixed restored rollbacks overwriting overlapping external edits, and fixed repeated model tool-call ids affecting sibling turns.

### Image Generation

- Added AI Illustration for automatic or on-demand assistant message illustrations with inline locking, version switching, source image editing, generation presets, dynamic LoRA selection, and session-only failure badges.
- Added Image Studio for free image generation and source image editing with lossless chat image attachments, a global Character Archive with Danbooru tag lookup and conversational AI Profile Builder, and connection profile binding including OpenAI-compatible multimodal chat image backends.
- Added cross-backend character reference images, style and mood references, and img2img switches with live backend compatibility conflict warnings, alongside Workbench ComfyUI API-format workflow AI iteration and sandboxed prompt simulation review.
- Removed the 10-minute ComfyUI generation timeout.
- Fixed character image prompt sharing updates silently ignoring failed saves or overwriting another character's settings after switching characters.

### Connections & Models

- Added Gemini 4, gpt-6.1-sol, gemini-3.1-flash-lite-image, and gemini-nano-banana-2.1 support, updated model lists, 1M context limits for supported Claude and MiniMax models, Gemini image-model thinking levels, and Claude Haiku 5 thinking summaries, and centralized provider capability rules to reject unsupported combinations explicitly.
- Decoupled **Reasoning Effort** from **Show chain of thought** visibility across providers without artificial effort clamps, aligned chat-completion sampling, reasoning, and tool parameters with each provider's API, and extended **Additional Parameters** to every chat completion source.
- Preserved lossless multi-turn thinking signatures, native protocol parts, and token usage across Gemini, Claude, OpenAI Chat, and OpenAI Responses while stripping incompatible replay fields when switching providers.
- Restored verbatim native HTTP response passthrough for streaming and OpenAI Chat completions, returned compatibility supersets with native fields by default for other non-streaming providers with explicit native-only opt-in, and delivered internal generation metadata over a dedicated WebSocket channel.
- Moved plain-text function calling orchestration, trigger management, history normalization, strict parsing, and format-correction retries to the backend, and enabled plain-text tool calls on models without native tool support.
- Added live chat streaming previews for designated string tool-call arguments across Gemini, Claude, OpenAI Chat, OpenAI Responses, Cohere, and plain-text function calling, with native Gemini and Claude argument streaming and reconnect recovery.
- Added automatic continuation for paused Claude server-tool turns, source citation display below assistant messages merged across continuations, and full turn metadata preservation when the server saves a generation after a client disconnect.
- Added per-profile network proxy settings to chat completion connection profiles, multi-select deletion to the connection-profile picker, official base URL normalization across chat, embedding, and rerank profiles, model list fetching and connection tests for embedding and rerank profiles, and a warning when both Base URL and a legacy proxy URL are configured.
- Removed the upper limit on LLM tool-call retry counts across plain-text function calling, built-in extensions, and TTS NPC attribution.
- Fixed older Claude models keeping thinking enabled when falling back to a forced JSON-schema tool, and fixed non-streaming Gemini, Claude, and Cohere requests converting HTTP 200 error payloads into empty replies.
- Fixed Gemini chat completions failing on multiple tool calls in one turn and dropping multi-turn tool call and response pairing ids.
- Fixed Vertex AI requests to the `us` and `eu` multi-regions using an invalid hostname, and fixed embedding profiles rejecting Vertex AI service-account authentication.
- Fixed a timed-out request's retry reusing the same generation id, fixed OpenRouter streamed reasoning details accumulating per delta, fixed plain-text function calling stripping unparsed call markup from reply text, fixed mismatched stream payload shapes losing text, and fixed legacy proxy preset migration losing the profile proxy password.

### Multi-Agent Orchestrator

- Embedded the orchestration flow editor, run inspector, run history, timing statistics, presets, skills, custom tools, and plot notes into Workbench.
- Removed the "Orchestrator running..." toast from spec, agenda, loop, and single-agent runs, removed duplicate hidden planner instructions from agenda mode, and standardized missing-id iteration tool errors.
- Fixed orchestrator runs in spec, agenda, loop, and single-agent modes showing as failed in the Run panel after being manually stopped, and fixed agenda and director profiles ignoring worker concurrency, run limit, and abort-discard settings.
- Fixed CardApps and CardApp Studio being unable to read or switch the card's orchestration preset, and fixed external card preset switches leaving stale orchestration editor drafts.
- Fixed agent presets, stages, and nodes with non-ASCII ids breaking across editing, global apply, agenda-to-spec copy, and regeneration, and relinked unambiguous v2.8.0 node matches on load.
- Fixed the default custom tools returning to a spec preset after removing all custom tools, fixed spec AI iteration failing on string-shorthand nodes, and fixed editing duplicate stage or node ids modifying only the first entry.
- Fixed unsaved orchestration editor edits being discarded by structural edits, host refreshes, chat or profile switches, or character auto-saves, and fixed failed or overlapping preset writes, global draft misdirection, and preset skill sequencing.
- Fixed orchestration Iteration Studio setting an agent's API or prompt preset without access to available connection profiles and chat completion presets.
- Fixed director and takeover replies being lost or losing their Stop button when the Prompt Manager recounted tokens or a background task such as **Auto-select** ran concurrently.

### Memory Graph

- Embedded the Memory Graph network, timeline, data table, schema editor, and settings workspace into Workbench, and added a configuration studio for reviewable AI edits to schema, prompts, node text, and character-delta parameters.
- Unified hierarchical and cross-depth compression onto a single-summary rollup model across all node types with direct failure reporting, partial manual-compression saves, an unlimited **Compress until done** option, and Workbench rollup compaction.
- Redesigned extraction cadence and built-in floor-hiding settings with quick presets, a live animated preview, visibility-gap warnings, a default cadence of every 2 AI replies, and a standalone **Extraction Mode & Crawl** section.
- Added **Concurrent extraction** mode, editable **Extraction Template** and **Edge Rules** settings, a from-floor rebuild mode in the range rebuild modal, unlimited crawl candidate limits when set to 0, separate World Info toggles for extraction and LLM recall, and failure-reason retry notices, while recording an opening event on rounds without narrative.
- Removed hidden recall selection constraints, recent-turn exclusion filtering, and the 600 upper limit on **RPM limit**, and aligned extraction, crawl, and compression prompts with runtime fields.
- Fixed Memory Graph automatic and manual compression loops stopping at a fixed round cap, and fixed manual compression being skipped when **Auto compression** is disabled.
- Fixed Memory Graph extraction, rebuild, fill, and compression errors being mislabeled as recall injection failures, fixed full rebuild omitting edit and delete tools, fixed node edits rejecting title changes, and fixed extraction writing duplicate reverse edges.
- Fixed Memory Graph LLM recall failing to drill into always-inject event rollups, fixed RAG recall applying the per-type quota before filtering always-inject nodes, and fixed recall caching fallback or empty results on failure, running on empty graphs, or leaking across turns.
- Fixed Memory Graph schema iteration failing on read-only fields, fixed **Force Update** types failing with a cadence, fixed rejected extraction operations being dropped, fixed retry prompts contradicting the validator, and fixed regenerating a turn during extraction processing deleted content.
- Fixed clearing **Tool-call retries** submitting 0 instead of the default, fixed blank **Exclude recent assistant turns** and **Max merges per type** fields submitting 0 or 1, and added missing Chinese translations for graph inspection and extraction messages.

### Request Inspector

- Unified strict wire-protocol parsing across generation, persistence, and the Request Inspector, surfacing protocol mismatches and malformed responses with collapsible raw diagnostic payloads.
- Added plain-text function call inspection with parsed arguments, failure diagnostics, retry chains, and per-region raw text toggling, and added an **Abort** button to terminate in-flight requests on both client and server.
- Added a **Tools** section with expandable scrollable parameter tables, inline image previews with elided base64 in **Wire Request**, outbound reasoning effort and network proxy display, and generated images in image generation records.
- Added a tunable `requestInspector.byteBudgetBytes` buffer budget, removed the 8192-character list search truncation, and surfaced list and detail load failures while preserving the previous view.
- Fixed the Inspector showing the stored provider key instead of an overridden auth header, fixed streamed reasoning details rendering per fragment instead of merged entries, and fixed image generation records missing prompts and parameters.

### Storage & Sync

- Added encrypted [S3 Sync](/operations/sync/s3-sync) and a unified [Sync panel](/operations/sync/) with [automatic sync](/operations/sync/#automatic-sync-and-schedule), schedule settings, [pending sync decisions](/operations/sync/#pending-decisions), [chat branches and restoration notices](/operations/sync/#chat-branches-and-restored-chats), change-tree conflict previews with secret masking, device label retention, cross-device **Undo last sync**, and [administrator private-address controls](/getting-started/deployment/configuration#sync-private-addresses).
- Added per-namespace global state storage across quotas, backups, migrations, and sync, added an admin **Backup Settings** page in the Account window with immediate runtime reload, and extended the **Clean-Up** tool to scan state data while rendering categories lazily on expansion.
- Automated merging of character stats, group files, and character-card recent-chat metadata across synced devices, embedded detected LAN addresses in pairing links, verified reverse connections before pairing, and surfaced LAN sync errors via notifications and debug logs.
- Excluded `.git` metadata entries from user backup archives and rejected `.git` paths and symbolic links across backup restores, cross-mode restores, global extension archive imports, and sync directory walks.
- Fixed user backup archives and restores grouping the entire `backups/` directory under settings instead of partitioning chat, secret, and settings backups by category, and preserved modification timestamps in cross-mode restore.
- Fixed SQLite, MySQL, and PostgreSQL backup restores erasing existing data on corrupt archives, database connection errors, or non-Luker SQLite files, fixed cross-account DB restores leaving target accounts empty, fixed MySQL restores under `NO_BACKSLASH_ESCAPES`, fixed SQLite restores accepting invalid schemas or failing across volumes, and prevented crafted SQL backup files from executing arbitrary SQL statements.
- Fixed cross-mode restore reporting partial modifications when failing before destination writes and concealing failed snapshot rollbacks, and fixed failed storage migrations locking the **Storage Backend** page without a reset action.
- Fixed LAN Sync pairing authentication with user accounts enabled, fixed file-backed category omissions, missing deletions, and cross-engine conflicts on SQL storage, fixed false success reports on peer write failure, fixed character stats overwrites, background folder conflicts, and initial settings conflicts, and fixed Chinese translations for LAN Sync status messages.
- Fixed sync following symbolic links outside data directories, fixed filesystem name aliases, `.luker-state.` preset collisions, unreadable sync settings or image indexes being overwritten, SQL sync omitting dot-prefixed or double-dot names, and deleted character Data Bank attachments reappearing.
- Fixed ZIP restores stalling on large files or misclassifying bundled built-in extensions as third-party extensions, fixed onboarding overwriting Data ZIP profiles and personas, fixed immediate settings saves acknowledging stale payloads, and fixed the media deletion preview overflowing the screen.

### Client Apps

- Added native [iOS](/getting-started/clients/ios), [HarmonyOS](/getting-started/clients/harmonyos), and Windows, macOS, and Linux [Desktop](/getting-started/clients/desktop) apps with background keep-running on Windows and macOS, tray menus, custom data directory migration, native endpoint recovery dialogs, external-link system browser handling, and a **Check for pre-release updates** setting.
- Split Android builds into per-architecture and universal APKs with architecture-matched in-app updates, compressed the bundled Android runtime, optimized first-launch startup and storage usage, and added renderer heap snapshot and performance trace capture to Android and HarmonyOS diagnostics bundles.
- Moved client app **Refresh** and **Endpoint** actions to the top bar of User Settings.
- Fixed the Android app compiling frontend bundles at startup instead of using packaged assets, fixed Android startup failures after interrupted local service preparation, fixed Android update checks never reporting new versions, fixed Android crash reports not appearing after abnormal exits, and prevented the saved-key autosuggest popup from firing in the Android app.

### Performance

- Split settings, presets, characters, world books, and other stored data into account-scoped resources with ETag revalidation, bounded concurrent bulk resource reads, and resolved individual world book loads independently of slower siblings.
- Deferred loading of non-selected global presets, Advanced Formatting templates, and MovingUI presets until needed while running low-concurrency background preloading after startup finishes.
- Optimized first-screen startup, settings saving, hidden Prompt Manager rendering, and in-place prompt group collapse and expand.

### Themes

- Added declarative theme palette switching and the built-in **Lens** theme with Night, Mist, Ink, Paper, and system-following modes, and separated built-in themes into read-only version-managed assets with on-demand loading and standalone theme derivation.
- Fixed failed or overlapping theme edits, switches, updates, and deletions failing silently instead of rolling back and showing an error, and added missing Chinese translations for theme notifications and prompts.

### Notifications

- Replaced the built-in toast notifications with a theme-aware notification engine supporting drag-to-reposition, compact capsule minimization for persistent notifications, card enter and exit transitions, and display above modal dialogs.
- Added collapsible notification stacking with viewport-adaptive stepped edge peeking, severity dots and alert highlighting on the stack badge, and paused countdown timers for occluded cards.

### Update Notice

- Added a post-update modal displaying localized changelogs for all versions and dev builds since the last visit.

### Background Keep-Alive

- Unified page-leave protection, mobile background keep-alive, and in-app chat-switch confirmation with automatic task cancellation across generation, plugins, and sync, replacing the **Leave-page confirmation** setting.
- Added a streaming picture-in-picture window showing the current character, generation status, and live reply with a reopen button.
- Fixed picture-in-picture keep-alive failing to start on iOS and background keep-alive failing to exit after generation ended.

### CardApp

- Blocked access to `.git` metadata paths across CardApp file endpoints and character card imports, validated commit hashes on diff and rollback endpoints, and honored the configured Git backend.
- Fixed CardApp delayed initialization and character writes targeting the newly selected character after switching characters.

### Character Editor Assistant

- Added lossless image attachment support to CardApp Studio AI chat with multi-turn replay and automatic cleanup, pinned editing tools to the target character, removed the session count and 10-round tool-calling limits, and removed the **History** block from the settings panel.
- Fixed CardApp Studio file and session attributes breaking on quotes, fixed AI file creation reporting false drift or mishandling quoted paths, fixed non-404 read errors being treated as missing files, and guarded session saves against load errors or diagnostic writes.
- Corrected post-replace world book tool instructions, guarded rollback cleanup against deleting modified or bound world books, fixed a tool-call retry count of 0 resetting to 2, and fixed settings fields losing input during refreshes.

### Search Tools

- Reworked the pre-request search agent into a tool-call loop displayed in the Run panel with uncapped managed-entry reads, preserved multi-turn thinking signatures, and message edits retaining search results.
- Added Tavily, Exa, Serper, SerpApi, Z.AI, and DeepSeek search providers through a unified `/api/search/query` endpoint while restoring upstream `/api/search/searxng`, and added image search and webpage image extraction tools.
- Fixed the search agent discarding entries written before a failed round or on a text-free final round, and fixed its untranslated status line on Chinese locales.

### Skills

- Added optional bundling of a character's skills into exported character cards and standardized external modification conflicts to HTTP 409 responses.
- Fixed preset export confirms showing untranslated scope labels, fixed chat completion preset export skipping skill bundling when Multi-Agent Orchestrator is disabled, fixed newly opened cards not offering bundled preset skills, and fixed skipped or skill-less preset exports retaining previously imported skills.
- Fixed the Skill Manager file editor overwriting concurrent external changes on first save, fixed **+ New file** emptying an existing file, fixed opening Skill Manager overriding translations elsewhere in the UI, and fixed filesystem I/O errors being treated as missing skills.

### TTS

- Added a **Connection profile** selector and binding status to Google Gemini TTS in the TTS drawer, forwarding custom Google AI Studio endpoints, normalizing custom paths, and improving non-JSON upstream error handling.

### Chat

- Added the **Expand input bar on long drafts** setting enabled by default and the **Arrow key swipes** setting, and scoped the **Swipe gestures** switch to mobile devices.
- Fixed failed streaming generations leaving the streaming state active, blocking quiet generations and triggering false leave warnings, and fixed stopped streaming replies not being saved after a failed concurrent **Auto-select** generation.
- Fixed automatic chat backups not firing on metadata, group save, and server-side reply persistence paths, fixed missing backup directories or unreadable files breaking chat backup listing, added empty and error states to the chat backups browser, and prevented the chat backups list from collapsing in tall chat lists.
- Fixed group conversation renames, greeting loss, patch conflicts, and failed-load overwrites, and fixed chat rename failures hiding server errors or failing on Android and filesystems without hard links.
- Fixed character-switch form overwrites, out-of-order solo chat loads, ignored clicks while merge or split chat dialogs are opening, empty-input Send not continuing when **Press Send to continue** is enabled, and spurious "Chat save aborted" alerts on startup.
- Escaped closing tags inside sanitized message style blocks.

### Character Cards

- Updated character card replacement to rename the character and its chats to the new card name.
- Fixed client memory exhaustion when deleting large character cards, fixed card replacement failing on tag imports, fixed deleting nested extension fields leaving internal sentinel objects, fixed export warnings garbling non-ASCII world book names, fixed directly copied cards losing their first extension change, and validated folder names for imported CharX and BYAF character assets.

### World Info

- Added multi-select deletion and zip export to the world-book picker.
- Fixed concurrent World Info saves and reads overwriting newer edits, retaining failed writes, dropping sibling pending saves, or repopulating caches after deletion.
- Fixed auxiliary world books being lost during character creation with a warning on unconfirmed embedded bindings, fixed the bulk-set-field dropdown menu styling and clipping, fixed HTML in world book names rendering as page content, and fixed the Traditional Chinese page counter.

### Presets

- Added multi-select deletion and zip export to preset and template pickers, and improved performance for card-bound presets.
- Fixed card-bound presets sharing a name with a global preset returning the inactive global preset, fixed concurrent preset switches overwriting another preset's regex rules and settings, fixed untouched Default presets showing unsaved changes on new installs, fixed Completion Preset Assistant edits not syncing to active controls, and fixed Completion Preset Assistant advanced prompt fields losing input during refreshes.

### Regex

- Added a **Performance detection** switch enabled by default, and allowed plugin regex rules to target plugin requests and replies separately.
- Fixed global, character, and preset regex saves silently swallowing failures, leaving switches flipped, or removing sources before cross-scope moves succeed.
- Fixed invalid regex entries automatically modifying saved data, fixed missing-id script actions, fixed clicking edit on read-only plugin rules in the Regex Debugger, fixed **Allow anyway** not applying or persisting, fixed capture-group plugin rules without trim strings aborting regex execution, and fixed card-bound preset chats rendering the first message with the previous preset's regex.

### Server Plugins

- Added on-demand npm dependency installation including optional dependencies for server plugins on desktop and Android.
- Fixed Android server plugins failing to load host modules through relative paths.

### Third-Party Extensions

- Hardened system Git invocations for extension management with restrictive configuration overrides and branch argument validation.
- Fixed Prompt Manager refreshes bypassing third-party extensions that replace the prompt list renderer, and fixed third-party extensions reading the SillyTavern version receiving the Luker version.
- Fixed checking versions, switching branches, and updating extensions and server plugins in mobile apps, restricted Git environments, and repositories whose remote URL omits `.git`, and prevented unreachable remotes from clearing local branch and commit info.
- Fixed narrow screens truncating extension version details, fixed non-Git folders showing an empty branch suffix, fixed lost request message references across generation events, fixed non-streaming responses carrying an event-stream content-type, fixed card-bound preset switches not updating the active preset name, and fixed duplicate preset names.

### Platform

- Updated SillyTavern compatibility to 1.19.1, and unified the Account, Backup & Restore, Sync, Storage, and Admin panels into one Account window.
- Added `@funnycups/luker` npm CLI packaging, automated release publishing, in-app npm updates, dev version label formatting, and unified Luker application data directory storage for global mode.
- Added `disableUpdateCheck` and `LUKER_` environment variable overrides for configuration, a **Diagnostics** menu, a server log buffer byte budget, and Docker image Git build metadata.
- Validated target user existence across admin delete, backup, migration, and storage inspection actions, and fixed an unauthenticated request body parsing denial-of-service vulnerability by parsing bodies after access checks and capping pre-login account routes at 100 KB.
- Fixed Docker images omitting the SQLite native binding and built-in documentation files, and fixed Docker login sessions expiring after image updates.

### Extension API

- Added Workbench registration APIs on `context.workbench`, Run panel helpers on `context.runPanel`, structured image generation on `context.imageGeneration` and CardApp `ctx.imageGeneration`, runtime regex management on `context.regex`, live behavioral summary builders on `context.behaviorSummary`, and unified background activity guards on `context.activityGuard` and CardApp `ctx.activityGuard`.
- Added global state helpers, `captureTaskPromptContext`, `readFloorStateSnapshot`, `chatWorldInfo.getActivationTrace`, `openRequestInspector`, `createScopedI18n`, `character.presets.rename`, `stateErrors.CONFLICT_CODES`, `connectionProfiles.embedding`, `connectionProfiles.rerank`, `PresetManager.ensurePresetHydrated`, live getters for `streamingProcessor`, `tags`, and `tagMap`, proxy-unwrapping `ctx.characters` lookups, and orchestrator character saved-mode and preset override helpers.
- Added streaming tool-reply preview opt-in via `registerFunctionTool` `streamingPreviewArgument`, `ToolManager.getStreamingPreviewTargets`, preset `extensions.luker.streaming_tool_reply`, request-hook `luker_streaming_tool_reply`, and `StreamingProcessor` `toolCallPreview` and `showingToolCallPreview`.
- Added `sha256` to `context.skills.readFile`, `expectAbsent` to `context.skills.writeFile`, `expectedInstalledHash` to `context.skills.delete`, World Info post-activation hooks and isolated prompt-context snapshots to `generateTask`, and `listEntries`, `discardEntries`, tool-call id collection, strict abort detection, inline diff rendering, skill target registration, and request routing to `ctx.iterationLibrary`.
- Updated `saveSettings` and `writeExtensionField` with explicit outcomes, strict baselines, and stale-write protection, propagated failed character extension writes, fixed preset extension writes for card-bound presets, and changed Memory Graph read API fields to `snake_case`.
- Removed retired `ctx.iterationLibrary` exports including `storage`, `ui.apply`, `ui.toolcall`, `zoomOverlay.closeExpandedDiff`, `zoomOverlay.beginLineDiffResize`, `runner.abortUtils.isNoToolCallExtractionError`, `tools.lorebookWrites.applyLorebookCommit`, `tools.lorebookWrites.applyLorebookProposal`, and ProposalBus `hasPendingSiblingsFor`, removed `prompt_json` from `generateTask`, and removed `fields` from Memory Graph `compactNodes`.

### Fixes

- Fixed the loading screen getting stuck on iOS and iPadOS Safari, and fixed iOS Safari background action menu buttons closing without triggering.
- Fixed generation progress notifications playing the system sound in the background, and fixed settings save failures hiding errors or still proceeding with reloads, redirects, or `/forcesave` success notices.
- Fixed mid-chat message deletion, insertion, and reordering desyncing floor-bound extension state, fixed state replay dropping full-replacement patches, and fixed broken state log recovery misidentifying failing floors.
- Fixed background Prompt Manager refreshes interrupting drags or causing flicker, fixed Prompt Manager modifying default templates on load, fixed prompt assembly failures hiding errors, and fixed stuck swipe locks when Horde generation is disallowed.
- Fixed <span v-pre>`{{each}}`</span> rendering nothing for inline JSON literals containing <span v-pre>`}}`</span> or ending right before closing braces, such as <span v-pre>`{{each::{"a":1,"b":2}}}`</span>, and fixed token count estimation erroring when a tokenizer fails to load.
- Fixed built-in extension translations overriding core UI and other extensions, aligned Chinese UI names for Memory Graph and Multi-Agent Orchestrator, fixed missing content in long mobile extension drawers, and fixed **Auth & Limits** admin tab alignment, while skipping empty blur layers when Blur Strength is set to zero.

</details>

### New Contributors
* @MCSeekeri made their first contribution in https://github.com/funnycups/Luker/pull/44
* @AX995 made their first contribution in https://github.com/funnycups/Luker/pull/49
* @xzhouzhou758 made their first contribution in https://github.com/funnycups/Luker/pull/53
* @Archeb made their first contribution in https://github.com/funnycups/Luker/pull/64
* @suyunxing made their first contribution in https://github.com/funnycups/Luker/pull/69
* @Cis-Evo made their first contribution in https://github.com/funnycups/Luker/pull/72

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.8.0...v2.9.0

## v2.8.0 (2026-10-01)

- **SQL Storage Engines & LAN Sync**: Added SQLite, MySQL, and PostgreSQL storage engines with resumable migration, cross-mode backup conversion, Storage Inspector, and incremental LAN Sync with per-file conflict resolution.
- **Orchestrator & Memory Graph Expansion**: Added built-in director presets, preset-scoped skills, custom tool authoring in Iteration Studio, a graph revision workbench, plotline nodes, crawl extraction mode, and persistent injection lookback controls.
- **Unified Generation & Protocol Support**: Added OpenAI Responses, unified generation pipelines and cross-turn thinking replay, moved token counting to background workers, and added per-profile timeouts and retries, auto-continue on truncation, WebSocket auto-reconnect, and TTS NPC dialogue attribution.
- **Iteration Studio & Card Management**: Added durable tool-call replay, diff cards, on-demand field reads, and explicit errors in Iteration Studio alongside multi-preset card bindings, message-anchored prompts, local-binding preservation on card replace, and chat merge and split.
- **Request Inspector, World Info & Auth Polish**: Displayed reasoning blocks, signatures, embedding, and rerank traffic with automatic retention clean-up in Request Inspector, redesigned mobile World Info editing, and refined OAuth initialization and translations.
- **Mobile Keep-Alive, Crash Diagnostics & Upstream Sync**: Added Android crash diagnostics bundles, crash-loop safe mode, native downloads, and mobile Picture-in-Picture and audio keep-alive alongside SillyTavern 1.19.0 alignment.

<details>
<summary>Detailed changes</summary>

### Multi-Agent Orchestrator

- **Added two built-in director presets**: Default (Memory Graph + Search) and Default (No Memory Graph, No Search).
- Agent preset pickers can import the bundled agent presets in one click.
- **Skills can now be bound to orchestration presets**, and the binding survives renames, deletions, and exports.
- Skill tools are available only to orchestration agents, not the main chat.
- **Custom tools can now be authored and test-run inside the iteration studio.**
- The orchestration preset dropdown can directly select global or per-character agent presets.
- Each preset can define a world info filter that applies wherever agents read the book.
- Loop, spec, and agenda agents can force-activate dormant lorebook entries.
- Runtime agents gain world book browsing tools to list visible books and inspect entry indexes and contents.
- Spec and agenda agents now read Open Notes.
- User regex now applies to what agents read and what they output.
- Raised agent round limits and removed hidden upper bounds from configurable settings.
- Reworked the orchestrator settings drawer into Agents, Tools & Skills, and General tabs, and all changes save automatically.
- The run panel shows per-agent timers.
- Finished rounds collapse automatically when a run ends.
- Improved the simulation review experience.
- Concurrent sub-agent dispatches wait for the first streamed chunk to reuse the upstream prompt cache.
- Spec preset cards show which nodes bind them.
- Draft editing is now a per-agent tool permission, enabled on the main agent by default.
- Switching the director preset no longer overwrites the user's chat completion preset files.
- Deleting a chat completion preset clears references to it from orchestration presets.
- Custom tools embedded in an imported character card are reviewed before they are registered.
- Editing spec and agenda presets now keeps tools, skills, and default-tool state.
- The Open Notes panel refreshes as agents write and reports failed writes.
- The running indicator no longer covers the toolbar.
- Stopping a run now halts immediately instead of waiting for the current round to end.
- Fixed stale preset selections after creating or renaming presets; sub-agents deleted from a character card are no longer brought back by the global config.

### Memory Graph

- **Added a graph revision studio** where the AI proposes changes as reviewable diff cards with rollback.
- **Added thread nodes** that track long-running plotlines.
- Extraction gains a crawl mode: it first explores the graph structure and starts from a rough outline, saving prompt tokens.
- Simplified recall to LLM and RAG modes, with optional rerank and query rewrite.
- Recall is now balanced across node types, so one dominant type no longer crowds out the rest.
- **Added a recency horizon for always-injected nodes**; nodes beyond it fall back to normal recall.
- Setting the recall query window to zero now uses only the last user message.
- Removed the length cap on RAG recall queries.
- Event extraction now separates what a character lived through from a mere mention, and merges symmetric relations into a single edge.
- Event extraction scales detail with hierarchy depth and classifies psychological state and NPC baselines.
- Graph editor saves and compressions anchor at the floor they actually cover; a failed batch edit no longer applies the rest of its batch.
- Vector search returns concrete events only, without rollup summaries.
- User regex now applies to the text extraction reads.
- Reorganized the settings drawer into Recall, Extract, Graph, and Advanced tabs, with field help throughout.
- Fixed empty replays wiping the graph, stale vectors leaking after a chat reset, and read failures going unreported; deleted event summaries no longer leak into the world info scan.
- Swipe regenerations reuse the recall snapshot from the same turn.
- Swiping the opening greeting no longer invalidates the memory graph.

### Character Card Editor (CardApp Studio)

- Fixed a batch of card-editing reliability issues: applied edits no longer roll back on their own, the rollback button works again, and duplicate diff cards are gone.
- Replacing a character card now offers world book choices: import the new card's embedded book, keep the previous book, or merge the two in the editor.

### Iteration Studio

- **Sessions in all four studios now persist and replay tool calls and results across reloads.**
- **Tool calls render as diffs**, and message cards show the assistant's thinking.
- **Regenerating a step now undoes its already-applied edits first**, and every user message gains an Edit button.
- The AI now reads only the fields it needs instead of reading everything up front, and failed edits come back with a clear diagnosis.
- Failed tool calls now return the real error and reason instead of silently doing nothing.
- Session histories moved to per-character storage, and closing a popup flushes pending changes immediately.

### Presets & Prompt Manager

- **A card can now bind multiple chat completion presets**, with a default and a clear-all control.
- **Prompts can attach to an existing message** instead of only relative positions.
- Preset-scoped world info now survives export and import.
- Prompt entries can be dragged into existing groups, and sub-group rendering is fixed.
- Plugin prompt structure is reworked for prompt-cache reuse, making repeated requests faster and cheaper.
- Saving an orchestration profile to a card now offers to embed the chat completion presets it references.
- Clearing card-bound presets now offers to save each snapshot to the global library first.
- Card-bound presets can be renamed and no longer depend on a stale global name.
- Third-party extensions reading the preset list now see the active card-bound preset.
- Fixed stale sampler and prompt values left behind after switching presets.
- Prompt Manager reports render failures and falls back to the identifier for entries without a name.
- Edits to a card-bound preset are saved back to the card instead of being lost.
- Deleting a preset now purges its associated state everywhere.

### Connections & Models

- **Each connection profile can now set its own request timeout and retry policy.**
- **Connection profiles can now auto-continue when a response is truncated**, with a configurable attempt limit.
- **Added an OpenAI Responses chat completion source.**
- **Custom models are now saved per connection profile**, so switching profiles no longer mixes them.
- Kimi gains partial prefill and correct reasoning forwarding.
- Added support for the newer Claude 5 and Opus 4 models, and dropped obsolete beta flags that blocked Bedrock.
- Advanced request settings fold into a collapsible drawer.
- Google AI Studio now retries when a request is blocked by safety filters instead of failing, and Vertex model listing is fixed.
- OpenRouter adds a Gemini history cache, with a configurable number of recent turns left uncached.
- The Custom source now forwards reasoning effort and omits the parameter when set to Auto.
- The connection manager warns when Claude prompt caching is combined with squashing post-processing.
- Fixed the model picker selecting a wrong model.
- Fixed profile switching overwriting the model field.
- Fixed "Save and Update" skipping the profile write when the exclude list was unchanged, which dropped additional parameters.
- Fixed /model with no argument not reading the input box.

### Generation & Streaming

- **Unified the generation pipeline for chat completions, text completions, NovelAI, Kobold, and image generation**, fixing generation under Bun.
- **Claude, DeepSeek, and OpenRouter thinking content now persists and replays across turns.**
- Stop requests reach providers immediately, so a ComfyUI image job can be interrupted mid-run.
- Token counting and token encoding are configured independently.
- Recovered generations reconnect to the live stream.
- Token counting moved off the main thread so long prompts no longer freeze the UI, and more tokenizers are bundled locally.
- Upstream errors now arrive as proper error responses instead of hanging streams, and error text is no longer truncated mid-message.
- Empty responses are retried automatically.
- Hiding a message now hides its tool call records as well.
- Unknown models fall back to client-side tiktoken tokenization.
- **WebSocket connections reconnect automatically after a drop.**
- Fixed WebSocket connections failing on https pages and inside iframes.
- Fixed aborted requests being rejected by request validation and leaving the underlying stream open.
- Fixed third-party response wrappers not applying to non-streaming requests.
- Fixed the retry prompt still appearing after a user aborts a request.
- Fixed Claude requests failing due to whitespace-only message blocks in converted history.
- Fixed DeepSeek requests failing when tool_choice was sent in thinking mode.
- Fixed Gemini force-merging consecutive same-role messages.

### Chat & Characters

- **Replacing a character card now preserves its local bindings**, asking per category when the new card conflicts.
- Card replacement now shows a structured full-screen diff overview.
- **Chats can be merged in a chosen order or split at chosen points.**
- Streaming token usage is displayed and normalized across providers.
- Chat search now covers older messages that are not loaded yet.
- Pending chat saves now flush on page unload, save conflicts recover automatically, and save failures show the server error.
- Chat file names no longer accumulate duplicate extensions.
- Rapid character switching no longer writes to the wrong chat.
- Fixed the reasoning editor being left behind when committing or cancelling a message edit.
- Character saves surface real errors, and embedded lorebooks survive edits and world deletion.
- The open chat stays selected across card replacement, character reloads, and unshallowing a character.
- Opening a recent chat no longer creates a phantom empty chat file.
- The Manage chat files popup highlights the currently open chat.
- Replacing a card with the same file again now works after a failed replacement.
- New group chats no longer hit a save conflict on the first message.
- First-run onboarding no longer blocks characters and group chats from loading.

### World Info

- **Reworked mobile World Info editing** with a cleaner layout that survives viewport switches.
- Lorebooks embedded in a card stay bound across reloads, and deleted entries stop leaking into exports.
- World books with array-form entries import and edit correctly.
- Exporting a card whose bound world book cannot be embedded now shows a warning.
- Deleting a missing world book no longer errors.

### Request Inspector

- **Request and response views now display reasoning content, thinking blocks, and signatures.**
- The upstream native finish reason is displayed alongside the normalized one.
- Vector embedding and rerank requests are recorded.
- Non-streaming requests and early failures are recorded, and streamed responses are inspected chunk by chunk.
- **Added a configurable retention window**, with expired records cleaned up automatically.
- Fixed HTTP 200 responses with an error body not being marked as failed.
- The inspector and streaming usage stats now cover OpenAI Responses instructions, input, function calls, images, and reasoning tokens.

### Storage & Sync

- **Added SQLite, MySQL, and PostgreSQL storage engines** with an admin migration panel and resumable migrations.
- **The Backup Manager now converts backups between storage modes.**
- Added a storage inspector with subdirectory browsing.
- Restore archives upload in chunks with retry and resume.
- **Added LAN Sync**: two Luker instances on the same network can pair, sync incrementally by category, resolve conflicts file by file, and undo the last sync.
- LAN Sync saves peer credentials and warns when a pairing link belongs to a different account.
- Migrations between file-system and database backends preserve chat integrity and timestamps.
- Deleting a chat or character now offers to delete associated media as well; character asset folders are deleted with the card.
- Unsafe file names are now rejected before being written to storage.
- The Backup Manager groups its data-category selection into its own section that applies to download, restore, and migration links.

### TTS

- NPC dialogue lines are now attributed to their speaking character, with per-quote playback.

### Search Tools

- The pre-request agent no longer collides with world info operations.
- Injection depth and role fields now hide when the entry position is not At Chat Depth.
- Search snapshot write failures now report the reason instead of being silently dropped.

### UI & Mobile

- **Android gains a crash diagnostics bundle**, and a crash loop disables all third-party extensions into safe mode.
- Android adds a debug recording toggle that writes native events and logs into crash reports, with a copyable diagnostics snapshot in the endpoint dialog.
- Android runtime and endpoint notifications gain a reload button.
- Android cold start is faster, and debug builds can upgrade in place over release builds.
- Chat export now uses native download on Android.
- The iOS keyboard no longer breaks the viewport layout.
- Fixed Android viewport-height and full-width layout quirks.

### Authentication & Users

- New OAuth accounts start with the provider profile picture, OAuth-only accounts reject password login, and debug export details are admin-only.
- Fixed the default avatar pointing at a nonexistent file.

### Internationalization

- The lazy-load media setting, log viewer time filters, and the Swipe picker now ship with Simplified and Traditional Chinese translations.
- Fixed the admin panel treating quota and OAuth status values as translatable text.

### Platform

- Now tracks SillyTavern 1.19.0.

### Completion Preset Assistant

- **The iteration workbench can import an existing chat to work from.**
- Edit conflicts and already-applied operations are now reported.

### Background Keep-Alive

- Added a mobile keep-alive toggle using picture-in-picture or audio so off-screen generations keep running, with audio playing only while generating.

### Extension API

- Added character state read, patch, and batch-get helpers, exposed saveChatDebounced, and added lookup APIs for recall results and inline memory-graph UI.
- Character replacement world book decisions now run in the core replace flow.
- Checkpoint creation now emits a branch-created event so plugins can copy chat-bound state.
- Fixed chat metadata assignment and chat-scoped variable persistence.
- Floor state now exposes a log size accessor.

</details>

### New Contributors
* @hershalakenya519-arch made their first contribution in https://github.com/funnycups/Luker/pull/17
* @Illustar0 made their first contribution in https://github.com/funnycups/Luker/pull/25
* @KronosXup made their first contribution in https://github.com/funnycups/Luker/pull/27
* @Bobpage-sys made their first contribution in https://github.com/funnycups/Luker/pull/31
* @jojo552 made their first contribution in https://github.com/funnycups/Luker/pull/32
* @liushuangls made their first contribution in https://github.com/funnycups/Luker/pull/33
* @ZZZdragondYNGPHX made their first contribution in https://github.com/funnycups/Luker/pull/36
* @chieftain4201 made their first contribution in https://github.com/funnycups/Luker/pull/42

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.7.0...v2.8.0

## v2.7.0 (2026-06-13)

- **Orchestrator Preset Libraries & Run Panel**: Added global and character-scoped preset libraries across all orchestration modes, replaced trace popups with the live streaming Run panel, and added subagent regex search, global lorebook editing, and immediate stop handling.
- **Performance & Startup Responsiveness**: Moved long-prompt token counting off the blocking path, made startup version checks non-blocking, and improved chat view and Prompt Manager responsiveness.
- **Diagnostics & Stability Fixes**: Moved debug export bundling to the server with full Request Inspector history, hardened floor-state corruption recovery, and fixed Memory Graph floor anchoring, Claude prompt caching, and World Info drawer resets.

<details>
<summary>Detailed changes</summary>

### Multi-Agent Orchestration

- Added preset libraries — each mode (spec / agenda / loop / director) can hold multiple presets across global and per-character scopes, and legacy single-slot config migrates into the default preset on first open.
- Added a run panel that slides in beside the chat (or up from the bottom on mobile) the moment a run starts, streams reasoning, text, tool calls, and sub-agent activity in real time, can be reopened from a floating pill after dismissal, and shows accumulated token totals in the header.
- Retired the old runtime-trace popup — the run panel takes over everywhere.
- Sub-agents can now use regex to precisely locate matches and get line-level output across chat history, world-info entries, SKILL files, and the director's in-progress draft.
- Iteration studio in the global scope can now read and write world info.
- The completion-preset assistant's orchestrator-adaptation mode now performs a structural sanity check that flags agent-identity content, SKILL references, and jailbreak response-shape verbs landing on the wrong layer.
- Fixed the director-mode stop button so clicking it halts between tools and during sub-agent waits instead of waiting for round boundaries; a fast stop followed by regenerate no longer starts two agents writing to the same slot.
- Improved text-selection marker performance in the simulation popup.
- Fixed the Clear Character Override and Reset to Defaults buttons.

### Character Editor Assistant

- Unless the user explicitly names them, the AI no longer writes into the scenario, system prompt, or post-history instructions fields — content is steered into world info instead.

### Iteration Studio

- Diff cards for individual changes now render consistently across every popup.
- Brighter palette closer to GitHub's.
- Improved iteration studio prompts.

### Memory Graph

- Memory Graph commits are now correctly anchored at the operation's trigger floor.

### Performance

- Long-prompt token counting no longer blocks the UI.
- Improved chat-view and prompt-manager performance.
- Made the startup version check non-blocking so a slow network can't freeze startup (thanks to @1362278443 for the PR).

### Fixes

- The one-click debug export bundle now ships the full request-inspector history.
- Floor state no longer gets stuck on a broken history log — the broken floor and its sibling commits are truncated, the bad portion is archived as an orphan log, and earlier floor state is preserved intact.
- Fixed the world-info drawer resetting after toggling entries.
- Fixed the Claude backend prompt cache when system content is merged into the first user message by post-processing.
- If the uploads directory is deleted after startup, uploads no longer fail permanently; the directory is recreated when needed.

### Default SKILL

- Anti-cliché SKILL adds a new numeral + classifier ban.

### Documentation

- Added agent preset documentation.
- Added documentation on authoring custom orchestration tools.
- Added a recipe "Customize per-card orchestration" walking through three actions — generate a card-specific orchestration from one sentence, use simulation and annotation to mark clichés and unexpected output so the studio can refine the orchestration, and have the AI write a custom tool that validates output format.

</details>

### New Contributors
* @1362278443 made their first contribution in https://github.com/funnycups/Luker/pull/12

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.6.1...v2.7.0

## v2.6.1 (2026-06-07)

### Search

- Stop gating orchestration tools on plugin enabled/preRequestEnabled flags

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.6.0...v2.6.1

## v2.6.0 (2026-06-07)

- **Skills Subsystem & Custom Orchestrator Tools**: Introduced global, character, and preset-scoped skills with bundled writing skills, opened custom tool registration and per-agent tool overrides across all orchestration modes, and added World Info diff editing in Iteration Studio.
- **Sandboxed Simulation Review**: Added silent generation simulation across Multi-Agent Orchestrator and card and preset assistants with full chain inspection, triggered lorebooks, and inline annotations fed back into AI iteration.
- **Client-Side Tokenizers & Performance**: Moved major JSON and SentencePiece tokenizers to the browser for instant counting, freed detached list DOM nodes, and made regex sections independently collapsible.
- **Immersive Mode, Mobile & Backup UX**: Synced immersive mode state across devices with an on-screen exit control, improved Android back navigation, crash stack capture, and authenticated streaming downloads, and added per-file backup restore progress.
- **Core Stability Fixes**: Fixed multi-source streaming state crosstalk, takeover swipes, variable shorthand logging, Memory Graph corruption recovery, and extension load ordering.

<details>
<summary>Detailed changes</summary>

### Highlights

- Added a new Skill subsystem: capture reusable writing methods, character voices, anti-trope rules, and curation playbooks as SKILL.md files, save them per global / character / preset scope, mount them per sub-agent as chips inside the orchestrator, and have the runtime inject the matched skill directory into the agent's context; ships with 21 bundled Chinese-language creation skills (character voice, story brainstorming, anti-trope, memory curation, and more), can be authored interactively from the iteration studio or the completion-preset assistant dialog, and is included when characters or presets are exported and imported.
- Added a custom-tools system for the orchestrator: register your own tools for the AI to call across all four modes (Agenda, Spec, Director, Loop), with the built-in memory, web search, and preset management exposed as opt-in tools, per-agent override panels for selecting which tools are enabled, and an inline review flow for tools embedded in imported character cards.
- Added a simulation review popup: clicking "simulate" in the orchestrator or in the character / preset assistants now actually runs a real quiet generation and shows the full agent chain, the final output, and the world-info entries that fired; you can highlight text to add inline annotations, re-run with one click, and the annotations flow back into the studio AI as guidance for the next iteration. Write tools are sandboxed during simulation so nothing leaks into real data.

### Multi-Agent Orchestration

- Added lorebook write tools inside the iteration studio: the AI can disable or rewrite world-info entries on the active character, every change lands as a diff card you approve or reject one by one, and only the approved set is committed when you press Apply.
- Added a per-sub-agent cap on tool-call rounds in Director mode: critic-style sub-agents can stay tight at one or two rounds while memory-scout-style sub-agents get a wider budget.
- Added an enable / disable toggle next to each mode's character-override config, so you can temporarily fall back to the global config without deleting the whole override.
- Extended the reasoning trace to Spec, Agenda, and Loop modes, so Claude thinking, OpenAI o1, and similar reasoning content now show up there too.
- Runtime trace now pairs each tool call with its result inline under args / result / error labels instead of scattering them across the timeline.
- Hardened sub-agent identity framing: sub-agent prompts are reshuffled into a four-section meta frame so they stop drifting into "let me continue the scene as the character" because of trailing role directives.
- Fixed character-override config in Director mode silently appearing not to save.
- Fixed sub-agents not seeing the in-flight draft on round one, which caused critics to give feedback against the wrong revision.
- Fixed memory-graph write rejections being swallowed: the AI now sees the actual failure reason instead of retrying forever.
- Fixed memory entries extracted from a deleted message lingering and being re-injected after a regenerate.
- Fixed the orchestrator not forwarding the in-flight floor when writing to memory-graph, which caused commits to land on empty placeholders.

### Character / preset assistants (CEA / CPA)

- The preset assistant's "orchestrator optimize" pass now moves rewritten guidance entries before the Chat History prompt by default, leaving only the jailbreak / unlock-style ones at the tail.
- Refined the preset assistant's guidance on managing prompt order inside presets, giving the AI better control over RP output shaping when revising a preset.
- Fixed the iteration dialog's Stop button giving no feedback on slow connections — it now turns disabled immediately and surfaces the abort state.

### Client-side tokenizers

- Moved the JSON tokenizers for OpenAI, Claude, and the HuggingFace family fully to the browser, so the live token counter next to the chat input responds without a server round-trip.
- Extended client-side tokenization to more sentencepiece model families: gemma, gemini, llama, mistral, yi, jamba.
- Arbitrary custom model names (OpenRouter IDs, private-deployment aliases, and so on) are matched to the right tokenizer, falling back to the server only when nothing matches.
- Inactive per-chat token caches are evicted on chat switch, keeping memory flat across long sessions.

### Immersive mode & mobile

- Immersive mode state now persists across reloads and restarts, syncing with the account between the web client and the Android app.
- Added a "Keep top bar in immersive mode" toggle in user settings; with it on, the chat area resizes to leave room for the bar instead of overlapping it.
- Added a floating exit button in the top-right when immersive mode is on and the top bar is hidden, primarily so iOS users without Esc / a back key can still leave immersive mode.
- Improved Android back-button behavior: a user-toggled immersive mode no longer gets forced off by the back key; the back key now closes open popovers and dialogs first; inside a chat, the back key first closes the current chat back to the welcome page, and a second press is required to actually exit the app.
- Fixed the Android app flagging a user-initiated exit as a previous-session crash and showing the crash report dialog on next launch.
- Improved Android crash capture so JVM uncaught exceptions and WebView renderer crashes actually carry a stack trace into the next-launch crash report.
- Replaced the system DownloadManager with in-app streaming for same-origin downloads in the Android client, with a progress notification and a failure-reason toast, fixing the case where the logged-in session was isolated from DownloadManager and the backup download failed.

### Third-party extensions

- Installing extensions from github.com/funnycups/ no longer triggers the "third-party extension" security warning.
- Translated the full third-party extension install confirmation dialog (title, "Yes, install" / "No, cancel" buttons, "don't show again" option) into Simplified and Traditional Chinese.
- Fixed cross-load-order regressions when multiple extensions are enabled together — combinations like ST-Prompt-Template alongside JS-Slash-Runner now render correctly.

### Backup & files

- The user-backup restore dialog now streams progress through analyze, snapshot, and per-file extract phases (file X / Y with a percent) instead of sitting on a static "restoring" message.
- Fixed imports of character-card world-info whose names had leading or trailing whitespace: they no longer open an empty editor or show misaligned entries.

### Interface polish

- The regex extension panel now lets you collapse and expand the Preset, Global, Character, Chat, and Scoped sections independently.
- The prompt manager and the regex script list no longer accumulate memory from leftover drag bindings during long sessions.

### Other fixes

- Fixed streaming replies from multiple OpenAI-compatible sources being parsed against shared global state when several chat completion sources were active.
- Fixed the Takeover plugin carrying the previous swipe's text and reasoning into a regenerated reply.
- Fixed the Takeover plugin losing reasoning and other extras when an over-swipe past the last slot was regenerated.
- Fixed the per-message variables feature not recognizing variable shorthand: <span v-pre>`{{.x = v}}`</span>, <span v-pre>`{{.x++}}`</span>, <span v-pre>`{{$g}}`</span>, <span v-pre>`{{.x ??= 1}}`</span> now leave no literal in the message and are logged as reads or writes.
- Fixed memory-graph failing to load when its data was corrupted: orphan nodes are now auto-pruned, state can recover from the backup snapshot, and the obsolete "chat change detected, will re-sync on next generation" toast was removed.
- Fixed the connection manager attempting to sync a field that no longer exists.

### Documentation

- Added trilingual extension-API docs under docs/development/extension-api/ covering character-overrides, the Skill iteration-studio surface, and the full character-editor-assistant API; the repo also picked up a lint that forbids plugins from importing each other or the core directly — they must go through the three-layer getContext() / getExtensionApi() surface.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.5.1...v2.6.0

## v2.5.1 (2026-05-27)

### Multi-Agent Orchestration

- Improved the default prompts for agents recalling from the memory graph in Director mode.

### Fixes

- Fixed the model remaining unchanged after switching OpenRouter API connection configurations.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.5.0...v2.5.1

## v2.5.0 (2026-05-27)

- **Built-In plugin-only Preset & Guides**: Added the plugin-only preset decoupling roleplay context from plugin tasks alongside quick import and help buttons next to preset selectors.
- **Memory Graph & Orchestrator Summary Quality**: Rewrote event summary and topic merging guidelines, added pre-creation node deduplication checks, and fixed Memory Graph branch tracking and director trace chat binding.
- **Preset Iteration, Performance & Mobile UX**: Expanded editable preset fields for Iteration AI, synced Android system bar colors with themes, added backup upload progress, and fixed mobile iteration dialog layout and long macro argument freezes.

<details>
<summary>Detailed changes</summary>

### Presets & help guides

- Added "Plugin Only" presets, separating role-playing settings (character design, character cards, scenes, worldbook, dialogue examples) and plugin task channels into two independent sections. Plugin commands are no longer treated as part of the AI's plot.
- Added a "?" help button next to all preset selectors: Plugin and Iterative AI presets can be imported into "Plugin Only" presets with one click; Multi-Agent presets will redirect to the Multi-Agent Getting Started Guide.
- The preset assistant's jailbreak mode also teaches the AI this section division, and generated jailbreak presets follow the new conventions.

### Preset iteration

- Expanded the range of fields that the Iterative AI can directly modify. Fields such as tool calls, agent-related switches, sampling, and multimodal can now be adjusted by the AI according to user intent.
- Added a "?" help button next to the "Reference Preset" selector, explaining what a reference preset is and when to select "None".

### Memory Graph

- Rewrote the event summary writing guidelines with a numbered outline format, category grouping by action type, and no quotation marks or repeated details, producing significantly shorter and more focused summaries.
- Event compression now merges different objects that share the same subject and action into one topic, eliminating mechanical item stacking.
- Extraction now requires the AI to check existing nodes in the graph one by one before creating or editing characters and locations, reducing redundant creation.
- Fixed the issue of the memory graph following when creating branch chats.

### Multi-Agent Orchestration

- The memory curation module now uses the new event summary guidelines and topic merging rules, keeping its quality consistent with the memory graph.
- Fixed the issue where the Director orchestration panel displayed "No running track in the current chat" after switching chats.

### Documentation

- Improved the Agent Getting Started Guide.

### Platform & experience

- User settings now show the compatible SillyTavern version, making it easy to check version differences.
- Status bar and navigation bar colors in the Android app now follow the theme color scheme instead of clashing with it.
- Data backup import now displays the upload progress percentage and processing status.

### Fixes

- Fixed an issue where the send button was truncated on mobile devices in the AI iteration popups (Chat Completion Preset Assistant, Character Card Editor, Orchestrator, Memory Graph).
- Diff cards in AI iteration popups now collapse by default, long history entries no longer vertically fill the page, and mobile devices no longer hit the WebView drawing layer limit.

### Performance

- Fixed long stuttering when STscript parses long parameters (extremely long base64, commands containing many pipes).

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.4.1...v2.5.0

## v2.4.1 (2026-05-26)

- Fixed loading of the completion preset assistant.
- Gate agent dispatcher for orchestrator
- Fixed an issue in orchestrator sub-agents.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.4.0...v2.4.1

## v2.4.0 (2026-05-25)

- **Multi-Agent Recipes & Tool Permissions**: Launched the Recipes walkthrough section for end-to-end multi-agent setup, added independent per-agent tool permissions, and refined the split-pane trace modal.
- **Iteration Dialog & Preset Assistant Upgrades**: Fixed post-approval stalls and missing edit feedback in iteration dialogs, added identifier-targeted prompt editing in Preset Assistant, refined orchestration optimization guidance, and fixed preset cloning.
- **Memory Graph Persistence Fixes**: Resolved silent state rollback after reloads across extraction, compaction, and editor writes, surfaced persistence failure toasts, and enabled incremental vector index syncing across reloads.

<details>
<summary>Detailed changes</summary>

### Documentation

- Added a trilingual Recipes section, whose first walkthrough takes a new user end-to-end through a full multi-agent writing workflow: spinning up an agent-only preset, splitting main-writing and iteration onto separate API routes, handing memory-graph extraction/recall/compression off to sub-agents, wiring in a search engine, and finally fine-tuning everything in the AI iteration studio, with a companion minimal starter preset and step-by-step screenshots.

### Multi-Agent Orchestration

- Each agent (main agent plus the 12 built-in sub-agents) can now have its own tool permissions, inherit-or-override per agent, with default tool sets tailored to each sub-agent's role (the memory curator gets memory-write permission, the voice critic gets read-only chat access, and so on).
- Polished the runtime trace popup so you can now read each agent's reasoning per round / per dispatch, the director panel is now a two-column layout, and the overview cards report main-agent rounds and sub-agent dispatch counts.

### AI iteration popup (shared by CardApp Studio, Memory Graph, and the Orchestrator)

- Fixed the popup stalling after you reviewed a batch of pending AI changes — Apply / Discard now resumes the loop automatically, so the AI sees which changes you accepted or rejected and adjusts its next move accordingly.
- Fixed the AI not seeing whether the previous round's changes actually landed; feedback now reports how many succeeded, how many failed and why, and which fields on which entries actually moved, so the AI stops re-proposing the same failed change.
- Fixed inline code snippets being unreadable against tinted message bubbles.
- Fixed diff cards flashing large white blocks on narrow / mobile viewports when a round proposed many changes.

### Memory Graph

- Fixed the severe data loss introduced in v2.3.0: auto extraction, auto compression, manual Fill Missing / Rebuild Recent / manual compression, and every editor add/edit/delete all looked successful in the UI but silently rolled back to an earlier state on the next refresh or message regenerate.
- Fixed silent save failures — a failed save now raises a trilingual toast with the full context so you can screenshot and report it.
- Fixed the vector recall index re-embedding 50 nodes from scratch every time you switched chats or refreshed; incremental sync now actually stays incremental across reloads.

### Preset assistant

- Added identifier-keyed tools for precisely editing prompt entries inside a preset (replace / insert / delete on content, plus enable / disable toggles), so the AI no longer mis-edits the wrong entry from index drift or retries the same dead toggle because it was writing to the wrong field.
- Rewrote the orchestrator-optimize mode guidance to split "process coercion that poisons the agent's tool-call channel" from "safe final-output decoration", producing sharper suggestions, and removed the director-preset warning banner that was a false positive.
- Fixed the "clone current preset to a new preset" tool silently failing; the clone now goes through and switches to the new preset.

### Other

- Fixed the Luker update banner showing the English source string regardless of UI language.
- Fixed an occasional "Chat patch conflict" on chat save that previously needed an auto-retry to go through.
- Fixed the CardApp third-party `sendMessage` silent option not actually being silent — messages still entered chat history; it now genuinely runs quietly and returns the AI's reply as a string to the caller.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.3.0...v2.4.0

## v2.3.0 (2026-05-25)

- **Unified AI Iteration Dialog**: Shipped a shared split-pane AI iteration dialog across Preset Assistant, Memory Graph, Multi-Agent Orchestrator, Character Editor, and CardApp Studio with inline diffs, tool toggles, lorebook reads, and automatic continuation.
- **Orchestrator & Memory Graph Advances**: Redesigned orchestration notes, added an intent scout subagent, exposed Memory Graph read, write, and compaction APIs, refined extraction prompts, and sped up mobile Memory Graph imports.
- **CardApp, Announcements & Self-Registration**: Added path-based variable operations, World Info viewing and recursion editing in Character Editor, administrator in-app announcements, and optional user self-registration.
- **Reliability, Observability & UX Fixes**: Hardened chat saving, added per-profile automatic request retries, full frontend log capture, Request Inspector endpoint fingerprints, and Claude and Gemini prompt cache toggles while fixing layout and localization bugs.

<details>
<summary>Detailed changes</summary>

### AI iteration popup

- Add a unified AI iteration popup across the five plugins — Completion Preset Assistant, Memory Graph schema, agent orchestrator, character editor, and CardApp Studio — letting the AI rework the draft right inside the popup, with split-pane live preview, multi-round dialogue, per-message tool-call visibility toggle, regenerate and rollback, inline apply with diff, auto-continue keyed to whether the AI is still calling tools, lorebook read tools, and an extension-settings entry for viewing and editing each popup's AI system prompt.

### Documentation

- Rewrite a large batch of docs covering orchestrator notes, the iteration-studio framework dev guide, and the new memory-graph API chapters, with terminology unified and CJK punctuation normalized.
- Add per-page social-card metadata to every page on the docs site.
- Round out localization for the admin panel and the AI iteration popups.

### Multi-Agent Orchestration

- Redesign orchestrator notes as an author-voice plot-thread tracker for the AI.
- Add an intent-scout sub-agent that cross-references user intent and emits lorebook-authoring directives.
- Tighten director and memory-related sub-agent prompts so they coordinate better, follow field discipline, drill the right hierarchy, and now hard-fail on platform-frame leakage like meta-narration, substrate names, or "previous round" references.
- Rework the character-override editing flow and drop the old AI quick-build entry.
- Raise the per-task max rounds for sub-agents from 8 to 16.
- Drop the hard auto-continue cap so it follows the active context scope, and persist the finalize state.

### Memory Graph

- Add a memory-graph read-only API and a session-style extension API, so third-party extensions can read and write in one call with automatic version commit.
- Add memory-graph write and compaction APIs, a memory-curator sub-agent, and improve the built-in extraction quality.
- Improve event-summary extraction by unifying it under a 7-step reasoning template with a self-check fallback.
- Tighten the memory-generation prompts to ban author-voice tails and made-up psycho-state labels, and strengthen alias collection, relation normalization, and location-state field discipline.
- Adjust per-batch event policy so an event is required per batch, with default-skip only for stable-fact types.
- Speed up large-graph import on mobile.
- Decouple the main-context injection window from the recall candidate pool.

### CardApp & character editor

- Extend the variable system with path-based set/delete and push/pop ops, wired through slash commands, macros, the JS API, and Studio AI.
- Improve CardApp Studio file ops by batching them through a unified edit channel with per-round approval.
- Add a lorebook viewer, paging, search, and a mobile tab layout to the character editor.
- Let the character editor's AI tools read and write lorebook recursion fields directly.

### In-app announcements

- Add an in-app announcement system that admins can publish through, with the bell auto-hidden in single-user mode and tri-lingual usage docs included.

### Stability & observability

- Significantly improve chat-save reliability, fixing several intermittent message-loss, missing-event, and post-edit/delete save-conflict issues.
- Add automatic request retry with per-profile retry counts, benefiting both text and image generation.
- Dump in-flight requests on process exit and emit diagnostic reports on native aborts.
- Show each request's upstream endpoint and key fingerprint in the request inspector, and surface the outbound wire payload alongside source messages.
- Capture all console levels into the frontend log buffer regardless of debug mode, so the exported debug log is complete.
- Improve the takeover flow with three explicit terminal states — committed, aborted, discarded — and a live timer plus final token count on the bubble.

### Security & access

- Add an opt-in self-service registration entry.

### Other experience

- Expose Claude and Gemini prompt-cache toggles in the connection profile.
- Add a manual entry manager popup to the search tools for maintaining stored entries.
- Allow role-scoped filtering in the advanced lorebook keyword search.
- Default lazy character loading on for new users for a faster startup.
- Polish preset wording in the "Model request" labels and drop legacy "Single Agent" framing.
- Fix unreadable detail small-text in toast notifications on colored backgrounds.
- Fix CJK button labels being stacked vertically.
- Fix the preset manager left drawer losing scroll position on preset switch.
- Fix the extension manager popup overriding live toggle state on refresh.
- Fix backdrop bleed-through making popup content blurry while scrolling.
- Fix script-set reverse proxy being overridden by the base URL.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.2.2...v2.3.0

## v2.2.2 (2026-05-18)

- Fixed an issue where orchestrator director mode could not read the mind map.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.2.1...v2.2.2

## v2.2.1 (2026-05-18)

- Improve the prompt structure for Director Mode.
- Hide and reorganize instruction-injection settings in Director Mode.
- Fix text not wrapping naturally in the CardApp Studio and character card editor pop-ups.
- Improve the input box size for the character card editor pop-up.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.2.0...v2.2.1

## v2.2.0 (2026-05-17)

- **Director Mode & Cascading Tools**: Introduced Director orchestration mode bypassing main LLM dispatch, added layered tool permissions across all orchestration modes, expanded runtime traces, and fixed tool-name compatibility and mode override bugs.
- **Connection Manager & Model Picker Overhaul**: Unified Base URL and reverse proxy settings into the API Endpoint drawer, added per-profile RPM rate limiting with live countdowns, dedicated Embedding and Rerank tabs, and input-driven model pickers.
- **Character, CardApp & Iteration Framework APIs**: Added data-driven character updates, strict extension field replacement, the reusable Iteration Studio shell, public message takeover APIs, floor-scoped variable writes, auto-apply toggles, and auxiliary lorebook reads.
- **Streaming Tasks & Recovery Improvements**: Added streaming task generation for OpenAI-family sources with per-plugin toggles, enabled default macro substitution for task messages, upgraded generation recovery to SSE streaming with inline reply previews, and fixed multi-provider non-streaming responses.
- **Save, Memory Graph & Backup Safety**: Surfaced chat write conflicts with debounced metadata saves, added per-type Memory Graph extraction cadence, protected overwrite backup restores with snapshot rollback, and validated server configs before save.
- **Server & Android Hardening**: Prevented silent backend crashes from log serialization and unhandled rejections, parallelized extension activation, added Android crash exit capture, and fixed Windows updater execution.

<details>
<summary>Detailed changes</summary>

### Multi-Agent Orchestrator

- **New Director mode.** An eight-agent ensemble — chat / memory / lorebook / epistemic / canon scouts, a plot brainstormer, and voice / continuity critics — produces the assistant message body directly through the takeover hook, bypassing the main LLM dispatch entirely. Director carries its own bundled `pure-preset` snapshot that is swapped in for the duration of each run so Main Prompt / NSFW / jailbreak / anti-cliché text from your active preset cannot leak into sub-agent context, with snapshot + restore mirroring the LittleWhiteBox pattern. Profiles can be exported and re-imported as JSON. The two critics were rewritten: `voice_critic` now hunts "data-person" prose (cold observation verbs, reporting-style dialogue, archetype mishandling, with a bilingual banned-term list aimed at Chinese RP); `continuity_critic` trusts the draft by default and only flags hard contradictions and knowledge-boundary violations.
- **New tools cascade.** The loop toolset (chat / memory / lorebook / note / search) can now be enabled on every orchestration node — loop mode itself, spec nodes, agenda agents, and director's main agent + sub-agents — all sharing the same `profile.tools.<ns>.<verb>` flag shape. Resolution is three-tier: per-node override → profile-root `defaultTools` → built-in. The UI exposes a profile-wide panel above the workflow board plus a per-node "Tools (override profile default)" collapsible at the bottom of every node body, with Enable-all / Clear-all quick actions.
- **Runtime trace panel expanded.** The existing trace popup now also exposes the full message thread of every node attempt and the loop agent — system / user / assistant / tool turns rendered as role-styled bubbles with collapsible tool_call and tool_result blocks. Agenda mode additionally gains a kanban-style todo board and per-round dispatch cards; the loop panel updates live, so messages added during rounds show up in real time.
- Fix: Anthropic's tool-name regex `^[a-zA-Z0-9_-]{1,128}$` rejects dots, so loop mode failed immediately when paired with Claude. The eleven loop tool names (`chat_read_range`, `chat_search`, `lorebook_search/get`, `memory_search/list_recent/get`, `note_add/delete`, `search_search/visit`) were renamed to underscore form, with a migration shim that normalises dotted names from older history so saved profiles and persisted tool-call payloads keep working.
- Fix: the global mode-selector dropdown was being overridden by `character.savedMode` inside dispatch, so a character with a spec override forced spec even after the user clicked loop. Dispatch now honours the most recent mode-selector click, matching what the UI scope label already showed.
- Fix: the orchestrator settings panel only subscribed to `CHAT_CHANGED`, so replacing a character card or AI-driven field writes left the panel showing the previous character's override-source label. It now also listens for `CHARACTER_REPLACED`, `CHARACTER_FIELDS_UPDATED`, and `CHARACTER_EDITED`.
- Docs: every mode opens with a default-flow diagram (loop / spec / agenda / director), default agents are tabulated with concrete RP examples carried through a shared Lin Wan / Luoyang scenario, and the trace-panel sections in each mode page include real-run screenshots.

### Memory Graph

- **Per-type extraction cadence and instructions.** Node types now carry two new fields: `extractEveryN` (default 1) gates the type to every Nth pass via `currentSeq % N == 0`, and `extractionInstructions` is appended to the extraction system prompt only when the type is active for the current round. When a type sits out a pass, its create / edit / delete tools are not exposed to the LLM at all — the model literally cannot output that table this round, so slow-changing tables like `location_state` save LLM calls without confusing the extraction agent.
- Fix: `isExtractableAssistantMessage` treated `is_system` as a permanent exclusion, but `/hide` flips that flag on existing assistant turns — so every hide/unhide shifted the extractable-seq rank, drifting stored node seqs against chat. Hidden turns now contribute the same memory weight as visible ones, matching the community convention that `/hide` controls prompt visibility, not memory.
- Fix: hybrid recall (vector + diffusion + optional rerank) kept running when `recallEnabled` was off, while the LLM recall path short-circuited via its internal guard. The recallEnabled check is now lifted above both branches so disabled-recall is uniform; `alwaysInjectNodes` ownership was also moved out of the recall functions so persistent lorebook injection still publishes the right id set to orchestrator dedup.
- Fix: manual `/delete` + immediate regenerate could run `MESSAGE_DELETED`'s cache refresh and the regenerate's WI-scan recall on two interleaved click stacks, so the recall read stale store cache. Mutation invalidation is now serialised through a module-level promise chain and the recall listener awaits the in-flight task.
- Fix: the edge editor was throwing "Edge form not found" because `openEdgeEditor` read form values via `jQuery` after `callGenericPopup` resolved — but `Popup#hide()` removes the dialog from the DOM before the promise resolves. Values are now captured inside the `onClosing` handler. The built-in edge-type preset list was also realigned to the canonical schema (added `involved_in / occurred_at / evidence / updates / advances`, dropped non-canonical `involves`, removed forbidden `located_at`).

### Request Inspector

- Tool calls returned by the model are now visible in the Response Body. Each `tool_call` renders as a card with a badge, name, id, and pretty-printed argument JSON, with a count surfaced in the section header. OpenAI `tool_calls`, Claude `tool_use` content blocks, and Gemini `functionCall` parts are all parsed (including streaming reassembly: index-merged OpenAI deltas, Claude `content_block_*` walks, Gemini interleaved text-and-function parts). Detail-level search now matches tool names and argument JSON too.

### Connection Manager

- **Reverse Proxy settings have been folded into a new "API Endpoint" drawer.** The drawer manages base URL and reverse-proxy password together — previously these lived in separate panels with overlapping semantics and ambiguous precedence. This refactor uncovered three follow-on issues, all fixed in the same release: cross-source plugin reuse let the main API's `base_url` bleed into the sub-profile (Claude main API with `base_url` ending in `/v1` carried over into a Gemini sub-profile, producing `https://claude-proxy/v1/v1beta/models/...:generateContent`); `ConnectionManagerRequestService.sendRequest` never forwarded `profile['base-url']` to the backend, so Gemini through an OAI-compatible proxy ending in `/v1` composed `/v1/v1beta/...:generateContent` and threw "Invalid URL"; and the proxy-password migration to the secret store made `readProviderSecret(...) || body.proxy_password || ''` short-circuit on any stale stored provider secret, silently overriding an explicit `proxy_password` shipped in the body — JS-Slash-Runner third-party scripts that supplied their own keys through `custom_api.key` had them replaced by a stale stored MAKERSUITE secret.
- **New per-profile RPM limit with a wait toast.** A sliding-window throttler gates both the plugin path (`ConnectionManagerRequestService.sendRequest`) and the main chat-completion path; bucket key is the profile id, so a profile reused across plugin and main chat shares the same window. A persistent toast shows a live "queued · next in Ns" countdown while waiting; `AbortSignal` cancels cleanly; `0` or unset = unlimited; text-completion paths are not gated.
- **New Embedding / Rerank tab inside the Connection Profile drawer.** Embedding and rerank profile management has been pulled out of Vector Storage and Memory Graph into a unified, inline-editing UI. The chat API panel auto-hides on those tabs to keep the visible source / url / key from suggesting it relates to the embedding profile being edited. Plugin pages keep only the profile-picker dropdown with a sync that clears the persisted id when the underlying profile is removed elsewhere. The deprecated SillyTavern Extras embedding source is dropped.
- **Unified input-driven model picker across reverse-proxy-capable sources** (OpenAI / Claude / Mistral / DeepSeek / xAI / Moonshot / Makersuite / VertexAI / ZAI plus the existing Custom). The text input is now the source of truth, the sibling `<select>` is a one-shot picker that mirrors it, and a `<datalist>` provides typeahead. The previous select-only flow forced `oai_settings.<X>_model` back to `model_list[0]` whenever the saved id was missing from a freshly fetched `/v1/models` response, silently overwriting custom ids that ship through reverse proxies whose listings don't enumerate them.
- Fix: `normalizeOpenAIBaseUrl` only checked the path's tail for `/vN`. Vendors that nest a category after the version (e.g. Baidu Qianfan's `/v2/coding`) had `/v1` wrongly appended, turning every request into a 404. Match `/vN` anywhere in the path now.
- Fix: refreshing the model list could re-insert the currently selected model into the dropdown even when it wasn't part of the freshly fetched list, leaving a non-listed entry pinned to the selector.

### Characters / CardApp / Studio

- **New data-driven character update API (`updateCharacterData`).** Character-field writes used to go through jQuery DOM (`$('#description_textarea').val(x)`) and rely on a synthetic click of the popup's save button; when the editor popup was closed the DOM elements didn't exist, so writes silently no-op'd while `saveCharacterDebounced` still fired (sometimes leaving ghost state, like a `data.character_book` mirror after a primary-world rebind that never actually rebound). The new API patches `characters[charId].data` with a dot-path map, emits `CHARACTER_FIELDS_UPDATED`, and persists via the same multipart shape `/api/characters/edit` already expects. Studio AI's `character_update_fields`, CardApp's `ctx.updateCharacterFields`, world-info's `charUpdatePrimaryWorld`, and orchestrator's persistence path all route through it now, so binding a world to a card works whether the editor popup is open or not.
- **New extension-field write semantics (`writeExtensionField` / `writeExtensionFieldBulk`).** These now opt into a `replacePaths` flag on `/api/characters/merge-attributes`: the full value becomes `data.extensions[key]` verbatim — sibling subkeys that the previous deep-merge silently preserved are no longer carried over. `updateCharacterData` now throws synchronously on `extensions.*` paths and points callers at `writeExtensionField`, so the silent-merge footgun is impossible to trip by accident.
- **New auto-apply toggle.** Both the iteration-studio shell (reused by the orchestrator AI iteration popup, the memory-graph schema editor, and any third-party plugin that adopts the shell) and the CardApp Studio composer now ship an auto-apply toggle: when on, write / patch tools land immediately instead of rendering the inline Approve / Reject card. Preference persists per extension.
- **CardApps can read character auxiliary world books.** `ctx.getCharacterAuxWorldBooks()` and an extended `ctx.getWorldBooks()` surface books bound via `world_info.charLore[].extraBooks` alongside the primary book. Pass `{ withSource: true }` to `getWorldBooks` to receive tagged entries with `source: 'character' | 'character_aux' | 'chat' | 'global'`.
- **Authoring vs runtime scope was split across the three exposure layers.** CardApp `ctx` no longer leaks `.jsonl` / `sidecar` filesystem terms, and chat lifecycle methods (`closeCurrentChat`, `doNewChat`, `getPastCharacterChats`, `deleteCharacterChat`) are now properly exposed via `getContext()` so third-party extensions can manage chats without reaching into private internals.
- Studio AI's world-book tools were unified around an explicit `book_name` argument. `list / query / get / upsert / delete_lorebook_entry` no longer fall back to the implicit primary-book; the new `luker_card_list_world_books` is the discovery entry point. Studio's `worldinfo_list_books` gains a `character_aux` source, and a new `worldinfo_search_entries` provides keyword search inside one book without loading the full entry set.
- Fix: when Studio AI returned prose + tool_calls in the same response, the chat showed the approval dialog (or tool result in auto-apply mode) before the explanatory text. `onAssistantText` now fires immediately after parsing, so UI order matches generation order.
- Fix: CardApp Studio's static reads (`fetchFileList`, `fetchFileContent`) and the runtime's `style.css` fetch hit the browser HTTP cache silently — the editor and AI's `read_file` could see stale content even after server-side `no-store` middleware was in place. Client-side `cache: 'no-cache'` is now explicit for these calls.
- Fix: `charaFormatData` invoked `syncCharacterBookFromWorldInfo` on every character save, serialising the bound world's full content into `data.character_book` — meant for sharing a card via PNG / JSON, not as a runtime mirror. The stale mirror later tripped `checkEmbeddedWorld` into popping the "import embedded lorebook" dialog for content the user manages elsewhere. Saves no longer write the mirror.
- Fix: three bugs in the post-character-replace lorebook sync popup conspired to turn the buttons into vertical "send" labels and let the AI-fallback path destructively replace both the old and new world books on failure. CSS scope is now anchored to `.luker-studio` so menu-button rules apply, and the destructive replace path was salvaged so failure no longer loses content.
- Fix: bulk filesystem operations (delete + recreate same-named cards, rename, import) didn't invalidate the in-memory recent-chat index, so the welcome screen's "Recent Chats" surfaced stale entries — including chats that no longer existed on disk, returning 400 when the user tried to delete them. Index is now invalidated at the same three call sites that already handle bulk fs changes for characters / groups.
- Fix: after a programmatic write to `characters[chid].data.extensions.world` via `updateCharacterData`, the hidden `#character_world` input still held the old value (the editor popup is a `display:none` div, not a dynamically mounted modal, so its 13 form-attribute associations are always live). A later form-based save would round-trip the stale value back. The form is now kept in sync after data-driven writes.

### Chat-Save / Floor Sync

- **409 chat-write conflicts are now visible to users.** Previously these were silently auto-recovered via rebuild-diff-retry (patch path) or refresh-retry (append path) — users and tests had no way to see drift happening, and the rebuild path itself recomputed a JSON Patch diff against fresh server state, producing wrong sub-replaces when messages shifted. A 409 now fires a "Chat write conflict" warning toast with endpoint name + first-three-ops summary + sent integrity slug, emits `CHAT_WRITE_CONFLICT` for instrumentation, dumps the client / server / live three-way comparison for each divergent index to the console, and resolves divergent fields down to nested paths rather than coarse top-level names — then routes to the full-save fallback every caller already had as a backup.
- Fix: the in-snapshot integrity slug was captured synchronously at queue time, so a queued save could ship with stale integrity if another save advanced the server in the meantime — the auto-illustrator plugin hit this on every image generation. Each send now refreshes integrity from the live `chat_metadata` immediately before transmitting (both single-chat and three group-save paths).
- Fix: the divergence diagnostic was reporting false positives when the client-side snapshot carried a `Date` object and the server fetch carried the equivalent ISO string for the same position — the underlying values serialise to the same JSON literal, so the server's `test` op accepts them as equal. The diagnostic now uses the same JSON-shape comparison the server applies, so identical-on-the-wire fields no longer get flagged.
- Fix: aborting a generation right before flush and then clicking regenerate produced a benign 409 (snapshot ≡ server, both diverged from the now-corrected client). The fallback full-save corrected it cleanly, but the user saw a misleading "chat write conflict" toast. This specific shape (`kind === 'snapshot'` and `divergence === null`) is now suppressed at the toast layer; the diagnostic event and console.warn still fire.
- The `luker_generation_id` retry-dedup token moved from `chat[N].extra` into an in-memory map keyed by chat path with a 60-second TTL per entry. The field no longer pollutes the persisted jsonl and no longer drives `mutated:[extra.luker_generation_id]` false positives in the 409 diagnostic.
- Perf: external-script variable updates triggered the full save chain on every write. `saveMetadata` now skips the chat clone in its metadata-only path (relying on the existing live-slice fallback), and `saveTokenCache` / `saveItemizedPrompts` coalesce via 1-second debounce with a dirty flag, flushed on `beforeunload`, on chat reload, and when a different chat takes ownership of itemizedPrompts.
- Fix: an upstream merge re-added `saveChatConditional` to the push-to-tail branch of `sendMessageAsUser`, but the previous `appendChatMessages` call was still in place. Every user message was being written twice (patch from a snapshot taken before `MESSAGE_SENT` / `USER_MESSAGE_RENDERED`, then again via append after those emits), and any listener that touched `message.extra` between the emits broke the dedup and produced a duplicate user message at the tail. The duplicate call is removed; the fallback design is restored.

### Generation / Task Stream

- **New `generateTaskStream` split-stream API for OpenAI-family streaming.** Returns `{ stream, result }`: an `AsyncIterable` of text / reasoning delta chunks alongside a Promise of the same normalised terminal result shape `generateTask` returns. `jsonSchema` works under streaming (chunks carry partial JSON, `result.jsonData` holds the parsed object); `tools+jsonSchema` mutex still throws synchronously; non-OpenAI providers throw `stream_unavailable` synchronously to enforce the user's explicit opt-in. Exposed at `getContext().generateTaskStream`.
- **New "Use streaming transport" toggle in five built-in plugins** (search-tools, completion-preset-assistant, orchestrator, memory-graph, character-editor-assistant; default OFF). When on, the plugin's `generateTask` calls wrap to `generateTaskStream(opts).result`, keeping the HTTP connection alive on long generations to avoid idle timeout on slow APIs. Non-OpenAI providers throw `stream_unavailable` rather than silently falling back, since silent fallback would violate the explicit opt-in.
- **`generateTask` now substitutes macros in caller-supplied `taskMessages` by default.** <span v-pre>`{{user}}`</span> / <span v-pre>`{{char}}`</span> / <span v-pre>`{{datetime}}`</span> / <span v-pre>`{{getvar::}}`</span> and any other shared-engine macro resolve at request time, with side-effect macros (`setvar` / `addvar` / ...) stripped via `skipSideEffects:true` so per-call substitution can't mutate `chat_metadata.variables`. Authoring flows (character editor, lorebook diff analysis, preset editor, CardApp Studio AI) opt out with `substituteMacros:false` because their job is to read or edit text containing literal <span v-pre>`{{...}}`</span> markers.
- Thinking activation is now driven by `reasoning_effort` instead of `show_thoughts`. Previously `show_thoughts` doubled as the on/off switch for thinking on DeepSeek / Moonshot / Z.AI, contradicting its "visibility only" UI label. Now `auto` omits all thinking parameters (let the provider default decide), any explicit tier sends `thinking.type='enabled'`, and `show_thoughts` retains visibility-only semantics across all providers. Gemini 2.5 Flash / Flash-Lite / Pro `auto` returns `null` instead of `-1` so `thinkingBudget` is also omitted.
- The Prompt-Post-Processing dropdown was collapsed from 7 options to 4 (`Merge` / `Semi` / `Strict` / `Single`). The `_TOOLS` variants only differed by 8 lines stripping tool role / tool_calls — legacy compat for backends that no longer apply. Old preset values (`merge_tools` / `semi_tools` / `strict_tools`) auto-migrate on load, and the misleading "no tools" warning on the function-calling toggle is rewritten to point precisely at `Single` (the only truly incompatible option).
- Fix: when upstream 1.17.0 split `generateRaw` into `generateRaw` + `generateRawData` (PR #5249), the openai-source branch's references to `llmPresetName` / `apiPresetName` / `apiSettingsOverride` ended up inside `generateRawData`, but the parameter list those three were added to stayed on `generateRaw`. Any caller hitting the openai path through `ctx.generateRaw` threw `ReferenceError: llmPresetName is not defined`. The parameter list now matches the shared typedef on both functions.
- Fix: non-streaming responses from Claude, Gemini, and Cohere weren't lifted to the chat-completion shape `generateTask` and friends expect. Claude only wrapped `content[0].text`, silently dropping `tool_use` and thinking blocks; Gemini detected `functionCall` on candidates but never emitted it into the reply; Cohere was forwarded as-is and had no `choices[]` at all, so `normalizeResponse` threw "openai sender returned no choices". `generateTask` callers (character editor, orchestrator task nodes, memory-graph) now work with all three providers in non-streaming mode.
- Fix: `ToolManager.parseToolCalls` short-circuits on the global `function_calling` toggle. The wip director branch added a `force` parameter to bypass that gate for extension callers that explicitly supplied tools (director-runtime, `generateTaskStream`), but the call site wiring was missing — so Claude `tool_use` content blocks were silently dropped from the streaming pipeline whenever the user kept the toggle off. The streaming sender now passes `force: normalizedTools.length > 0`, gating the bypass to requests that actually opted into tool calling.
- Fix: <span v-pre>`\{{...}}`</span> escapes in world book / extension prompts (teaching examples for side-effect macros like `setvar` / `addvar`) were leaking the leading backslash into the LLM's prompt, so the model would copy <span v-pre>`\{{setvar::a::1}}`</span> back into its reply and both the macro engine and op-log scanner honoured the escape — chat variables silently never updated. Brace-escape stripping is now confined to the generation request boundary.

### Message Takeover (Public Extension API)

- **New `createMessageEditorHandle` API plus `GENERATE_TAKEOVER_DISPATCH` event.** Plugins can now produce the assistant message body directly, bypassing the main LLM dispatch for the turn. The kernel owns chat-array mutation, DOM redraw, `MESSAGE_UPDATED` emission, placeholder push, post-generation pipeline (regex AI_OUTPUT, chat-save, tool-call detection), and `saveReply` routing — plugins focus on content generation. Director mode is the in-tree consumer; the kernel itself is plugin-agnostic.

### Variables

- **`setVariable(name, value, { floor? })`** is exposed on `script.js`, `getContext()`, and CardApp `ctx`. Without `floor` it writes straight to `chat_metadata.variables` (chat-scoped, persists for the rest of the chat). With `floor` it pushes a synthetic setvar op into `chat[floor].extra.var_ops` via the variable op-log, mirrored to that floor's current swipe — so deletion, swipe-out, swipe-back, and branching all reconcile through the rebuilder and roll back the same way an AI-written <span v-pre>`{{setvar}}`</span> literal would. The floor-bound path coerces value to string (op-log carries strings only); for structured per-floor state with its own commit log, use `ctx.lukerContext.createFloorState({ namespace })` instead.

### Iteration Studio (Developer API)

- **The AI iteration popup framework was extracted out of orchestrator into a reusable `iteration-studio` shell** at `public/scripts/iteration-studio/`. Adapters declare what an artifact looks like (`cloneWorkingProfile` + `getInitialProfile`), which tools edit it, how prompts are built, and how it persists. The shell owns popup lifecycle, conversation, history, abort, auto-continue, the auto-apply toggle, the LLM round-trip, and diff rendering (object recursion + inline line / word diff with zoom + splitter overlay). Two reference adapters ship: `orchestrator/iteration-adapter.js` (the existing AI iteration UI, now 47 lines instead of 480) and `memory-graph/schema-adapter.js` (new — an AI-edited node-type schema, opened from a new "AI Iterate Schema" button next to the schema editor). Third-party plugins consume it through `getContext().iterationStudio.{ open, defineAdapter, createSettingsBackedHistoryStore, ... }`.

### World Info

- Fix: the editor's `<select>` change handler treated every fire as a book switch and wiped the active search / filter, but two paths fired it on data-only updates — `reloadEditor` (via `WORLDINFO_UPDATED`, entry toggles, slash commands) and `deleteWorldInfo`'s post-list refresh. `reloadEditor` now reloads via `showWorldEditor` directly when the same book is selected, and `deleteWorldInfo` only re-fires change when the edited book actually changed, so deleting an unrelated book no longer clears the user's active search.

### Presets

- Fix: `persistPreset` diffed `existingPreset` against `preset` to compute a JSON Patch, but extensions like JS-Slash-Runner take a reference from `preset_list.presets[i]`, mutate it in place, then call `savePreset(name, sameRef)`. Both diff inputs aliased the same object, the patch was always empty, and `persistPreset` returned `mode='noop'` without hitting the server — so script deletions / toggles silently reverted on refresh. The patch path is dropped entirely; saves always POST the full preset to `/api/presets/save`.

### User Backup

- **Overwrite-mode restore is now snapshot-and-rollback.** Previously a restore deleted all selected category directories upfront (`rm -rf`), then streamed the archive into newly recreated empty ones — any failure during extraction (corrupted zip entry, disk full, process kill) left users with deleted old data and a partial new state, permanently losing whatever didn't get extracted. The upfront delete is replaced with a rename to `<path>.restore-snapshot-<ts>-<hex>`; on success the snapshots are discarded, on extraction failure the partial writes are cleared and the snapshots are renamed back into place. Disk usage briefly doubles for the duration of extraction, but renames are O(1) inode operations and the safety margin is now non-negotiable.
- Fix: after a successful `restoreUserBackupArchive` (or `/lan-migration/import` or `/import/data-zip`), the in-memory `recentChatIndexCache` still pointed at the pre-restore filesystem snapshot, so the welcome screen's recent-chats list looked stale even though opening a character card showed the freshly imported chats. The index is now invalidated at the same three endpoints right after the restore completes.
- Fix: the blue "Please wait..." progress toast lingered behind the success + warning toasts and the diagnostic report modal whenever a restore finished with warnings, because `toastr.clear` was only called from the finally block and `await showRestoreDiagnosticReport` kept the try block alive until the user dismissed the modal. The toast is now cleared inline as soon as the restore promise resolves, in both the Backup-and-Restore and LAN-Migration-import paths.
- The "Import Data ZIP" button in the Backup and Restore panel was a functional duplicate of "Select All + Restore Backup" (both POSTed to `/api/users/restore-backup`; the only difference was that this button ignored checkboxes and hard-coded `BACKUP_FULL_SELECTION`). Removed from the panel; the migration-from-Termux docs were updated across three languages to describe the six-step Backup and Restore flow. The same-named onboarding-wizard button targets a different endpoint and is preserved.

### Generation Recovery

- The in-flight recovery preview is now rendered as an **inline assistant-message bubble at the end of the chat** instead of a separate banner, using the same `.mes` layout (avatar + ch_name + mes_text) so it visually reads as the message that's currently being generated. A dashed-border status chip makes the recovering state explicit; the bubble is pure DOM and never touches `chat[]`, so the placeholder disappears cleanly when `reloadCurrentChat()` draws the persisted message in its place. It scrolls into view on first render.
- The client now streams recovery events over SSE (`/jobs/events-stream`) instead of polling `/jobs/status` at 1Hz. Server-side: a per-job listener set notifies subscribers on each `appendGenerationEvent` plus every terminal status transition (`awaiting_ack` / `persisting` / `completed` / `failed` / `cancelled`); the endpoint emits an initial replay-from-after_seq and then live `event` / `status` frames until terminal status. Client-side: `EventSource` auto-reconnects on transient errors; only a `CLOSED` ready state falls back to reload. Older clients or restrictive proxies that lack `EventSource` automatically use the 1Hz poll fallback.

### Admin Console

- Saves and imports of the server config that would prevent the next startup are now rejected pre-flight, with a localised message explaining what to fix. The two checked invariants are: (a) with `listen` on you must enable one of `whitelistMode` / `basicAuthMode` / `enableUserAccounts` (or set `securityOverride: true`), and (b) at least one of `protocol.ipv4` / `protocol.ipv6` must be enabled or set to `"auto"`. Changing the config no longer leaves you discovering at next launch that the server refuses to start.

### Server

- Fix: two paths could terminate the backend with empty stderr. The console wrapper installed for `backendLogBuffer` ran `JSON.stringify` on every non-string argument without a try-catch, so a circular reference or BigInt in any `console.*` argument made the wrapper throw `TypeError`; inside `process.on('uncaughtException')` the re-entered wrapper threw again and Node aborted, with the trailing `original(...args)` never reached. And Express 4 does not forward async route handler rejections to `next(err)`, so with no `unhandledRejection` listener Node 20+ promoted the rejection to `uncaughtException` and fed straight into the hijack-abort path. Both are now defensive: the wrapper falls back to `util.inspect` then `String()` and isolates buffer bookkeeping; an explicit `unhandledRejection` listener keeps a single failing request from killing the process.

### Android App

- WebView render-process death, native crashes, OOM kills, and ANRs all tear down the activity before `MainActivity` can write anything, so users used to see a loading spinner and a silent exit. `LukerCrashCapture` now reads the most recent abnormal exit via `ApplicationExitInfo` (API 30+) on next launch — `CRASH`, `CRASH_NATIVE`, `ANR`, `LOW_MEMORY`, `DEPENDENCY_DIED`, `SIGNALED`, `EXCESSIVE_RESOURCE_USAGE`, `INITIALIZATION_FAILURE` — pulls the full `traceInputStream` for ANR / native cases, persists to `filesDir/luker-last-crash-report.txt`, and shows it in a dialog with copy / share buttons. A per-package timestamp keeps the same report from re-popping. Below API 30 the poll silently no-ops.

### Updater

- Fix: Node 20.12+ rejects spawning `.cmd` / `.bat` directly without `shell: true` (CVE-2024-27980 hardening), so the post-pull `npm install` step failed with `spawn EINVAL` on Windows even though the `git pull` itself succeeded. `shell: true` is now set on win32; args remain hardcoded literals, so no shell-injection surface is added.

### Extensions Platform

- Extension activation is now actually parallel: previously the inner per-extension `await` chain inside the `for` loop made the trailing `Promise.allSettled(promises)` effectively a no-op, and the local `promise` var only held the pre-activate stages anyway. The `.then(activate)` and `.catch` are now folded into the chain stored in `promise` and the in-loop `await` is dropped, so `Promise.allSettled` at the end of the loop genuinely waits for activation to finish in parallel. The `manifest.dependencies` presence check is preserved.

### Miscellaneous

- The system avatar and welcome assistant now use the Luker logo (`img/logo.png`) instead of the SillyTavern logo; the `/echo` help example was updated and the orphaned `img/five.png` removed.
- Documentation: five new extension-API reference pages (World Info, Characters, Slash Commands, Macros & Variables, UI & Popups), with existing pages expanded across chat lifecycle, swipe API, extension prompts, media helpers, prompt envelope inspection, reasoning helpers, settings views, low-level generation primitives, service classes, i18n, settings storage, debug and scraper registration, tokenization, utilities, and symbols / constants. A new basics/macros guide ships across en / zh-CN / zh-TW. All changes mirrored to all three locales.
- Documentation: clicking the top nav on a zh-CN / zh-TW docs page no longer drops the reader on the English version — nav, sidebar, doc footer, outline, search labels, footer, and UI strings now live in per-locale `themeConfig`. A full triple-language audit also caught and fixed `changelog.md` being entirely zh-CN under an English title, plus four cross-language internal links in `memory-graph.md`.

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.1.2...v2.2.0

## v2.1.2 (2026-05-10)

- Fixed the issue where CardApp Studio failed to read character card information
- Improved CardApp Studio prompts.
- Fixed web update conflict handling

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.1.1...v2.1.2

## v2.1.1 (2026-05-09)

- Corrected and expanded the CardApp Studio documentation.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.1.0...v2.1.1

## v2.1.0 (2026-05-09)

- **Full-Stack CardApp Studio Editing**: Enabled character-scoped regex, Memory Graph, and Multi-Agent Orchestrator editing inside CardApp Studio alongside error logs, session history, and chat World Info APIs.
- **Unified Vector Config & Memory Graph Tools**: Added shared Embedding and retrieval settings in the API drawer for Vector Storage and Memory Graph, manual vector recomputation, and web search tools in loop mode.
- **Macros, Token Estimation & Performance Fixes**: Added object traversal in variable macros and frontend token estimation, reduced extension update check traffic, and fixed preset editing lag, plain-text function calling, and mobile preset group rendering.

<details>
<summary>Detailed changes</summary>

- **Variable macros support iterating over objects**
- **CardApp Studio allows operations on regex, memory-graph data, and multi-agent orchestration at the character card level.**
- Text output by CardApp Studio before each tool call is now correctly preserved and rendered
- CardApp Studio now displays CardApp error logs for easier debugging
- CardApp API provides interfaces for chat worldbook operations
- Fixed an issue where preset groups could not be opened on mobile devices
- Added configurations for Embedding API and Retrieval API in the API drawer
- Vector and Memory Graph plugins now uniformly reuse the Vector API configuration from the API drawer.
- Fixed an issue where plaintext function calls were not effective within built-in plugins
- Reduced data usage from extension update checks.
- Improved CardApp Studio prompts.
- Fixed an issue where CardApp Studio did not display session history
- The Memory Graph now supports manually recalculating vectors or computing missing ones.
- Reduced lag when modifying presets.
- Fixed rendering issues on some mobile devices
- Fixed issues with multi-agent orchestration in loop mode
- Loop orchestration mode can now call search tools from the search plugin
- Added a front-end token estimation feature

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v2.0.0...v2.1.0

## v2.0.0 (2026-05-07)

- **Official Documentation Site**: Launched the official Luker documentation site covering core guides, built-in plugins, CardApp authoring, and frontend and server plugin references.
- **CardApp, Studio & Preset Assistant**: Introduced the CardApp frontend character card standard, the AI-assisted CardApp Studio editor, and Completion Preset Assistant for guided preset and lorebook maintenance.
- **Floor State, Per-Message Variables & Memory Graph**: Added floor-aligned state and per-message variable tracking that rewind with deletes and swipes, upgraded Memory Graph with hybrid recall and schema migration, and added Orchestrator loop mode.
- **Presets, Prompts & World Info Overhaul**: Added collapsible nested preset and prompt groups, multi-lorebook binding, a bulk World Info field editor, deletion undo toasts, and decoupled presets from connection profiles.
- **WebSocket Proxy, Diagnostics & Security**: Added an auto-retrying WebSocket proxy tunnel, Request Inspector, reranking and Jina AI embeddings, redacted debug log exports, slow-regex protection, and random initial admin passwords.
- **UI, Performance & Mobile Refinements**: Modernized dialogs and drawers, added frontend performance sampling, smoothed long-chat and preset editing responsiveness, and improved mobile keyboards, small-screen modals, and the Android client.
- **Upstream Sync & Architecture Cleanup**: Synced with SillyTavern 1.18, moved character storage to V2-first with a unified generation layer, removed deprecated extensions and fallbacks, and fixed major save and streaming bugs.

<details>
<summary>Detailed changes</summary>

### ★ Documentation

https://luker.cups.moe

The official Luker documentation, covering most of Luker's improvements, built-in plugin usage guides, plugin development specs, and more — kept in sync across Simplified Chinese, Traditional Chinese, and English.

- Add a tri-lingual (zh-CN, zh-TW, EN) doc site as the single entry point for plugins, extension APIs, the CardApp spec, the memory graph, and more
- Add usage guides for the orchestrator, memory graph, CardApp, Studio, Floor State, per-message variables, auto-migration notes, and more, with screenshots and flow diagrams
- Add a server-plugin development guide and a preset API reference
- Add configuration/startup docs

### ★ CardApp & CardApp Studio

https://luker.cups.moe/features/cardapp.html
https://luker.cups.moe/features/card-editor/studio.html
https://luker.cups.moe/features/card-editor/walkthrough.html
https://luker.cups.moe/development/card-developers.html

CardApp is Luker's standardized form for "frontend character cards"; Studio is an AI-assisted code editor for CardApp authors — write, edit, and run all in one place.

- Add CardApp frontend character cards: a full kit covering server + frontend, CSS auto-isolation, the message render pipeline, chat/character-field/world-info APIs, AI tool definitions and an execution loop
- Add CardApp Studio: code editor, change-approval + diff view, multi-session, code autocomplete, one-click Git rollback, hot reload, full tri-lingual UI
- Iterate on Studio's prompt and toolset so AI-written code holds up
- Add world-binding: AI inside Studio can write AI-facing text straight into bound world-info entries.
- Mobile layout for Studio: bottom tab bar and responsive layout.

### ★ Multi-Agent Orchestration

https://luker.cups.moe/features/orchestrator/

- Add loop mode: a single agent runs its own tool loop, with a default loop prompt and a "delete note" tool
- Dispatch an event when orchestration succeeds so other plugins can pick up from there
- Loop mode can read and write the memory graph directly
- Persist iteration sessions
- Drop the hard iteration limit
- Add RPM rate limiting

### ★ Completion Preset Assistant

https://luker.cups.moe/features/preset-assistant.html

Add the Chat Completion Preset Assistant: an AI helper for editing presets, prompts, and world-info, with step-by-step previews — preset maintenance in one place.

- Rich toolset: default-preset creation, field readers, world-info toggles, assembled-prompt preview, etc.
- Persist session history and tool-call traces so you can step back through them
- Preset edits can be rolled back through change history

### Memory Graph

https://luker.cups.moe/features/memory-graph.html

- Add the hybrid recall pipeline (graph diffusion + cognitive operators)
- Add HTML-table rendering for the injection preview, plus responsive node-detail and injection-viewer layouts with copy support and collapsible search
- Automatic schema migration: legacy chats upgrade on load, with cycle protection and fallback, so nothing gets stuck
- Add two import modes (restore to original floor / bind to current floor)
- Rewrite event-compression rules: tighter summaries, rollup gets its own ruleset, flat compression across depths is supported
- Migrate onto the new Floor State core service so memory commits along floor-aligned diffs with cleaner semantics
- Add RPM rate limiting
- Improve the recall prompt structure to reduce token consumption.
- Remove legacy schemas and unused code paths; the prompt is leaner.

### Floor state

https://luker.cups.moe/features/state-system.html

Add Floor State — state that naturally rolls back and forward with the message floor; a win for plugin authors.

- Instance API for plugin authors, targeting specific floors or branches
- Branch chats inherit the commit log
- Orchestrator, search tools, and memory graph all migrated onto it

### Per-message variables

https://luker.cups.moe/features/variable-op-log.html

- Add the per-message variables feature: variable changes contributed by each message can be inspected and managed individually
- All variables involved in a chat automatically roll back or update as messages are deleted, swiped, or regenerated

### Unified message API

https://luker.cups.moe/improvements/generation-layer.html

- Add a unified message API replacing fragmented legacy interfaces — a clean LLM entry point for plugins

### Preset manager

https://luker.cups.moe/features/preset-groups.html

- Add the grouping system: collapsible panels, context menus, grouping by API
- Support nested sub-groups; expand/collapse in edit mode
- Fully decouple chat-completion presets from connection profiles
- Enhance import for preset built-in regex scripts

### Prompt manager

https://luker.cups.moe/features/prompt-groups.html

- Add the grouping system: collapsible sections, bulk toggle, batch toggle/set-as-extra/remove
- Support nested sub-groups
- Add advanced prompt search

### World info

https://luker.cups.moe/basics/world-info.html
https://luker.cups.moe/features/world-info-trace.html

- Add multi-worldbook binding: each chat can bind multiple worldbooks at once
- Add a bulk field-edit toolbar across every editable field, with single-field, composite (Trigger Strategy), tri-state (Matched Fields), and Injection Depth dialogs; one-click rollback
- Add configurable editor-field visibility so seldom-used fields can be hidden
- Expanded bulk entry actions
- Improve the search experience and add advanced search
- Full tri-lingual; mobile layout improved

### Extension API

https://luker.cups.moe/development/frontend-plugin.html
https://luker.cups.moe/development/server-plugin.html
https://luker.cups.moe/development/extension-api/

- Add an extension-API registry and lookup
- Add character-state read/write so state operations don't go through metadata calls
- Add a one-stop request API: connection profile, preset, message assembly, streaming — handled in one shot
- Add local Git capabilities for Studio and other upper-layer plugins
- Expose preset APIs to plugins
- Drop the old extras API

### WebSocket proxy

https://luker.cups.moe/improvements/ws-proxy.html

- Add the WebSocket proxy tunnel: LLM and image-generation requests forward over WS, with auto-retry on disconnect, for stable remote use

### Rerank & vectors

- Add reranking: visible similarity scores, a rerank endpoint, UI integration, full tri-lingual.
- Add Jina AI as a native embedding source
- Vector query endpoint can return raw vectors

### Request Inspector

https://luker.cups.moe/improvements/request-inspector.html

- Add the Request Inspector: per-user tracking of LLM and image-generation requests for diagnostics
- Tracks requests across all image-generation backends

### Image generation

- ComfyUI switches to WebSocket instead of HTTP polling, with polling as a fallback if WS fails

### Regex

- Add ReDoS and long-running regex detection so bad patterns can't freeze the session
- Drag-and-drop improvements; long-press on mobile no longer mis-triggers
- Fix the missing event firing after a regex is edited
- Handle invalid preset built-in regex script entries

### Undo

https://luker.cups.moe/improvements/other.html

- Add undo toasts for prompt and worldbook entry deletes — accidental deletes are recoverable

### UI modernization

- Refresh drawer panels with performance optimizations and updated styling
- Unify popup styles with the Studio design system
- Redesign orchestrator and memory-graph view popups

### Performance & experience

- Add a frontend self-profiling toggle so stalls can be captured and pinpointed
- Disable autocomplete by default to stop layout thrashing in long chats; when enabled, throttle more efficiently
- Trim unnecessary object clones — preset editing feels noticeably smoother.
- Reposition context menus inside viewport bounds so they no longer clip off-screen
- Adaptive chat width in Android WebView
- Batch OpenAI token counting in long chats
- Batch worldbook entry-title autosize on render

### Mobile

- Fix the mobile virtual-keyboard auto-popup and a handful of related input bugs
- Better touch spacing on preset and worldbook controls
- Adapt popups for small screens; small-screen popups no longer overflow
- Android app: WebView custom fullscreen, prefer system file chooser intents, broader JSON import, no restart on system theme change

### i18n

- Translation pass across many spots: the variable-op panel, SD generation toasts, worldbook bulk-edit, prompt grouping, rerank settings, etc.

### Logs & debugging

- Timestamps on all frontend and backend console logs
- Add one-click debug-log export with auto key redaction so it can be sent back as feedback directly
- Enhanced logging for Luker persistence

### Security & authentication

https://luker.cups.moe/guide/authentication.html

- Auto-provision a random password for unprotected admin accounts on boot instead of leaving them open
- Fix the built-in updater being unable to run in some scenarios
- Bypass basic auth for the LAN migration path; Android WebView handles Basic Auth prompts

### Model channels

- Custom additional parameters supported for DeepSeek and Claude
- Handle DeepSeek V4 reasoning content in tool-call paths
- Normalize native tool schemas for Claude and Gemini
- Normalize OpenAI-compatible endpoint URLs to accept flexible input formats
- Server-side message-transport persistence extended to more chat providers
- Function-calling prompt enhancements, including improved plain-text function-call prompting

### Fixes

- Fix RPM rate-limit semantics in the orchestrator and memory graph
- Fix memory-graph node ordering, injection-record updates, toast overwriting, persistence clobbering, and advanced-settings dialog scrolling
- Fix multiple prompt-manager and worldbook-entry styling issues
- Fix the chat-bound worldbook selector being unable to pick a worldbook
- Fix ComfyUI WS reconnection retry and the connection-manager API-add flow
- Stop the character-card editor from registering tools in main chat context
- Stop dropdown-search clicks from accidentally closing the drawer
- Fix SD generation toasts being undismissable, competing toasts, and broken generation.
- Fix the missing persistence integrity check that let stale data overwrite the chat record
- Fix WS-Proxy being incorrectly rejected by IP validation
- Fix WS-Proxy aborting requests due to bad close timing (the rc.2 root cause for "cannot send messages in the app")
- Fix the upstream-chat data-loss bug on load failure (now distinguishes "new chat" from "corrupted data" before any write)
- Fix the stream endpoint silently dropping errors — now logs full details and returns a 500
- Fix bootstrap responses carrying PNG data, which made the payload huge
- Fix reasoning slash commands not being registered during initialization
- Fix OpenAI error handling and prompt referencing, prompt-token-limit miscalculation, and SD exception handling
- Fix blob/iframe download handling
- Preserve custom fields when saving the character form (no longer dropped on save)
- Fix macro escapes: escapes are preserved across multiple paths; side-effect macros no longer re-fire during prompt assembly.
- Fix branch chats being saved to the wrong target file when switching branches
- Fix persona unbind state not persisting and migrated avatar filenames not being preserved
- Fix OpenAI freezing when bound presets are cleared
- Fix dropdown delete buttons being unresponsive on WebView touch
- Fix character-card validation kicking in before merged cards were normalized
- Fix several connection-profile switching bugs

### Refactoring & upstream sync

- Sync up to upstream SillyTavern 1.18
- Make character-card runtime and storage use the v2 format (drop the v1 fallback); legacy cards migrate automatically.
- Drop the built-in summarize extension (replaced by the memory graph)
- Drop legacy redirect routes and dead compatibility shims
- Drop the world-info string fallback in favor of entry arrays
- Split monolithic extensions into internal modules

</details>

### New Contributors

* @Youzini-afk made their first contribution in https://github.com/funnycups/Luker/pull/1
* @1432647 made their first contribution in https://github.com/funnycups/Luker/pull/3
* @atonal519 made their first contribution in https://github.com/funnycups/Luker/pull/5

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.32.1...v2.0.0

## v1.32.1 (2026-03-21)

- Update toggle icons for active state in manager

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.32.0...v1.32.1

## v1.32.0 (2026-03-21)

- Move global lorebook management into a drawer with pinned lorebooks, active summary, tag search, and bulk controls
- Add batch lorebook entry transfer and safer custom ordering via dedicated drag indicators
- Improve lorebook manager performance and rendering stability
- Add chat persona change reminders and stabilize chat/character persona bindings across chat switches
- Improve Character Editor Assistant with persistent conversation history
- Improve Orchestrator with persistent iteration history and diff-based change tracking.
- Allow safe chat switching and chat file actions during active saves, while keeping delete and new-chat actions correctly scoped and reducing accidental mobile swipe triggers.
- Improve search guidance for creating lorebook entries, including source-work handling, always-inject entries, and cache refresh after message edits
- Preserve regex extensions in character-bound presets and improve prompt/regex editor responsiveness

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.31.0...v1.32.0

## v1.31.0 (2026-03-20)

- Save pure text function calling retry settings to specific API preset
- Prefer Jina Reader for web visits in the search plugin.
- Avoid chat folder collisions on rename
- Fix gallery retrieval
- Guard editor rendering for invalid scripts
- Stop trimming graph on hidden messages
- Restore send controls after aborting generation
- Prevent welcome screen mixing with restored chats
- Improve preset switching performance
- Cap log viewer rendering budget
- Add log viewer search
- Restrict preset and regex reordering to actual drag handles
- Preserve UTF-8 across proxied chunks.
- Handle lorebook filenames with trailing spaces
- Add spacing between preset action buttons

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.30.1...v1.31.0

## v1.30.1 (2026-03-18)

- Fix startup loading issues
- Improve the documentation on plain text function call parameters.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.30.0...v1.30.1

## v1.30.0 (2026-03-18)

- Improve the development documentation on clearing World Book data when plugins reuse presets.
- Memory Graph, orchestrator, and search plugins can now manually disable the feature that includes World Book data in requests.
- Require World Book entries generated by the search plugin to use standard YAML format, improving entry quality.
- Add a frontend log toggle in user settings (disabled by default) to prevent plugins from printing excessive logs; enable during debugging to view error messages.
- Optimize preset saving performance.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.29.1...v1.30.0

## v1.29.1 (2026-03-18)

- Persist compression progress incrementally for memory graph
- Stop memory-graph runtime work before reset or import.
- Prevent overlapping scheduled memory graph updates.
- Avoid fixed background rendering on phones
- Improve the default memory graph schema and prompt.
- Prevent app restart on orientation change

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.29.0...v1.29.1

## v1.29.0 (2026-03-17)

- Add regeneration for plugin popup
- Persist popup tool turns across rounds
- Support greeting fields for character editor

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.28.0...v1.29.0

## v1.28.0 (2026-03-17)

- Add per-agent chat preset routing for orchestrator
- Add optional auto retry for pure text function calling
- Add event time field defaults to memory graph
- Refresh regex list on app launch
- Speed up app startup.
- Restore message_updated event on edit cancel
- Avoid clearing translations on edit cancel

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.27.1...v1.28.0

## v1.27.1 (2026-03-16)

- Fix error in quick response
- An API preset can now be set for the planner in orchestrator agenda mode.
- Fix regex state update

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.27.0...v1.27.1

## v1.27.0 (2026-03-16)

- Add plugin-only regex
- Restore UI state on startup.
- Improve dev docs
- Fix secret popup
- Use file import and export for memory graph
- Add node search for memory graph
- Support per-agent api presets for orchestrator
- Correct startup github icon link
- Improve the orchestrator generator prompt.
- Use XML model for pure text function calling
- Invalidate stale cached reads after writes

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.26.1...v1.27.0

## v1.26.1 (2026-03-16)

- Fix preset switching.
- Improve the pure-text function calling model.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.26.0...v1.26.1

## v1.26.0 (2026-03-15)

- Front-end and back-end performance and cache improvements: World Book rendering, first-screen startup, recent chat caching, the diff backend, front-end settings caching, and maximized concurrent requests.
- Improve the search plugin prompts; click Reset in the plugin settings.
- Improve the search plugin's execution logic.
- Reset the default injection depth for multi-agent orchestration to 0
- Add an interrupt button to the character card editor popup
- Introduce agenda mode for multi-agent orchestration: a planner dynamically decides which agents to invoke, free from the constraints of a fixed orchestration sequence.
- Orchestrator can now persist the orchestration type (agenda/spec/single) at the character card level
- Fix an issue where the character card editor triggered an error after updating a character card
- Improve the handling of emoji names.
- Add time and quantity filters to the front-end log display
- Immediately stop ongoing updates when the memory graph is disabled
- Search plugin results now roll back alongside user chat history.
- Fix an issue where the reverse proxy failed to load automatically when switching API presets.
- Redesign plain text function calls to align with Toolify's universal function calling model.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.25.3...v1.26.0

## v1.25.3 (2026-03-13)

- Fix assistant message duplication when regenerating.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.25.2...v1.25.3

## v1.25.2 (2026-03-12)

- Honor recall lorebook injection settings
- Optimize orchestrator generation prompt
- Sync persistent lorebook on inject setting changes
- Add swipe metadata in the event
- Fix issues in memory graph during swipe
- Move immersive mode toggle into user settings
- Ensure editor closes after saving
- Fix jsonl and regex selection in the app.
- Fix third-party extension issues related to hook order.
- Add more events for hook order

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.25.1...v1.25.2

## v1.25.1 (2026-03-11)

- Improve i18n coverage for Simplified and Traditional Chinese
- Fix an issue where apps could not import images
- Preserve the stop string when switching presets
- Fix occasional UI glitches in message editing.
- TTS now logs request details and catches errors on the backend
- Fix an issue where apps on some devices could not export files

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.25.0...v1.25.1

## v1.25.0 (2026-03-11)

- Inject critic feedback in the orchestrator.
- Add i18n for the app.
- Fix saving of messages influenced by regex.
- Preserve lorebook activation on undo
- Add undo for character cards

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.24.0...v1.25.0

## v1.24.0 (2026-03-10)

- Allow modifying function calling mode without selecting an API preset
- The character card editor now provides Lorebook search and retrieval tools instead of directly embedding the entire Lorebook
- Fix drawer UI display
- Correct overriding of memory graph advanced settings at the character card scope.
- Add a critic node type to orchestration—this node can review previous nodes and trigger retries for unsatisfactory parts
- Deleting chats, presets, or Lorebooks now provides a brief undo toast as a safety measure
- Character card exports now include the latest bound lorebook.
- Reduce stuttering when the IME opens or closes.
- Add visual flowcharts to orchestration so you can follow the entire process.
- Orchestration results can now be viewed in single-agent orchestration mode
- The app allows customizing endpoints in status bar notifications; non-local endpoints will not start local services
- Message editing events provide more detailed metadata
- Orchestration results now roll back with user message changes and deletions.
- Improve incremental update endpoints to reduce unnecessary full saves.
- Error and warning toasts for the memory graph will now be displayed persistently

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.23.0...v1.24.0

## v1.23.0 (2026-03-09)

- Manage backend plugins in frontend
- Improve plugin-scope regex handling and API.
- Fix orchestrator result injection.
- Fix author's-note injection for plugins.
- Expose search API for plugins
- Add SearXNG and Brave as search providers
- Continue the search agent loop even when a web fetch fails.
- Return detailed errors when a search fetch fails.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.22.0...v1.23.0

## v1.22.0 (2026-03-08)

- Switching chats now synchronously updates the status of the memory graph and search tools.
- Interrupting memory graph updates no longer results in graph data loss, and partially processed changes are saved.
- Fixed several callback issues with plain text function calls.
- Optimized the parsing of DuckDuckGo search results.
- Canceling message editing will no longer erroneously trigger message update events.
- A toast notification will appear if a memory graph update is interrupted.
- Optimized the prompts for the search plugin.
- Optimized prompts related to memory graph nodes and updates; these can be manually reset to the latest default values in schema and advanced settings.
- Added chat branching events.
- Chat branching will synchronize memory graph data to the new chat.
- The prompt manager can now search runtime prompts, such as messages within the chat history.
- Editing messages will no longer interrupt memory graph updates.
- Fixed and unified the injection settings for the memory graph, orchestration, and search plugins.
- Luker can now be started by specifying paths for frontend and backend plugins.
- Frontend and backend plugins for the app are now read and used directly from Android/data.
- Fixed an issue where messages were incorrectly hidden after the memory graph was turned off.
- The search plugin now incorporates two-stage queries and corresponding prompts like orchestration.
- Fixed the workflow for plugins requesting a rescan of the Worldbook.
- Fixed an issue where the search plugin could not inject search results.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.21.0...v1.22.0

## v1.21.0 (2026-03-07)

- **Unified Plain-Text Function Calling Runtime**: Standardized core and extension function calling with a main-chat plain-text toggle in the API drawer and consistent streaming and multi-tool replay.
- **Decoupled Web Search & Orchestrator Upgrades**: Separated web search from Orchestrator with DuckDuckGo support and Character Editor integration, and added node search, research viewers, and editable orchestration results.
- **Memory Graph Persistence & Stability**: Added incremental operation logs, chat baseline import, default character traits, configurable recall injection depth, and stronger rollback and abort handling.
- **LAN Migration & Core Polish**: Added secure LAN backup migration alongside World Info hook improvements, shared plugin lorebooks, regex list refreshes, and post-abort generation continuation.

<details>
<summary>Detailed changes</summary>

- Refresh regex script list when opening the drawer
- Stabilize image generation tracking and clear the generation toast after the last active job stops.
- Keep API profile stable when switching chat presets
- Support plugin post-activation world-info rewrite hooks
- Normalize runtime world-info payload handling for orchestrator and memory graph, including Quick Build context
- Unify function-call runtime across core and extensions with Toolify-style flow
- Add main-chat plain-text function-calling toggle in API drawer
- Support caller-owned no-tool handling, text-only prompt_json responses, and clearer multi-tool plain-text prompts
- Preserve assistant text extraction for array/parts payloads and normalize streaming plain-text tool calls
- Standardize tool-result replay as assistant/tool messages
- Add node search and knowledge iteration with chat-state persistence in orchestrator
- Fold long orchestration iteration messages and hide auto simulation payloads
- Simplify default orchestrator prompt templates
- Add orchestration research records viewer popup
- Rename capsule wording to orchestration result
- Allow editing the latest orchestration result
- Decouple web search from orchestrator
- Add integrated web-search tool flow in character editor assistant
- Add DDG provider and decouple search-tools API from global tool registration
- Clarify search-tools main-model visibility toggle, support preset-based agent selectors, add cancellable search toast, and reuse pre-request results on regenerate
- Add default traits column for memory graph character schema
- Add configurable recall injection placement in memory graph
- Exclude recent assistant turns from memory graph extraction
- Import memory graph as chat baseline
- Stabilize memory graph around chat mutation rollback, recall aborts, regenerate reuse, and stale follow-up cleanup
- Persist incremental op log in memory graph
- Use shared plugin lorebooks and refresh lorebook list after runtime creation
- Add a safe LAN migration flow for user backup, and clear the progress toast before download.
- Continue generation after plugin aborts and abort in-flight backend requests on client cancel

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.20.0...v1.21.0

## v1.20.0 (2026-03-02)

- Persistent nodes are now saved for the memory graph.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.19.0...v1.20.0

## v1.19.0 (2026-03-02)

- Clear generation toast for last image generation
- Improve the orchestration prompt.
- Stabilize state after bulk message deletion in memory graph
- Save additional parameters in the API preset.
- Fix preset deletion in character scope of orchestrator
- Support preset-linked lorebooks
- Add prompt search
- Always strip connection fields from preset import/export

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.18.0...v1.19.0

## v1.18.0 (2026-03-01)

- Avoid orchestrator agent timeout being applied to agent generation
- JSON parsing errors in agent generation now trigger a retry.
- Correct preset removal of orchestrator
- Clear the image generation toast when generation is aborted.
- Fix regex list rendering.
- Prevent duplicate message inserts under retry races

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.17.0...v1.18.0

## v1.17.0 (2026-02-28)

- Image generation toast now adds a button to interrupt generation
- The orchestrator generation model can see the global orchestration for reference.
- Reverse proxies of API presets are now saved with the preset itself
- Regex plugin now has regex for plugins. Any plugin/script can be added through the Luker interface
- Orchestrator now uses the plugin regex function to handle message hiding

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.16.1...v1.17.0

## v1.16.1 (2026-02-27)

- Save config.yaml to external storage

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.16.0...v1.16.1

## v1.16.0 (2026-02-27)

- Orchestrator now injects pure responses from the latest node.
- Add placeholder usage guide for orchestrator generation
- Stabilize regenerate cache reuse for orchestrator
- Add chain-of-thought reasoning for the orchestrator.
- Support Discord OAuth scope
- Migrate data to external storage for APP

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.15.0...v1.16.0

## v1.15.0 (2026-02-26)

- Fix issues when sending messages
- Add chat messages management
- Add warn before closing/reloading this page

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.14.0...v1.15.0

## v1.14.0 (2026-02-25)

- Fix an issue where author notes, dialogue examples, and other content could not be reused by plugin requests.
- Remove the 'thread' from the default schema of the memory graph.
- When switching presets, if changes are not saved, you will be prompted to save.
- Operations such as toggling presets or removing them from prompt order will now trigger an undo toast, allowing you to revert changes within a short period.
- Preset configurations such as temperature are now collapsed by default to prevent accidental modifications.
- Fix IME issues in full-screen mode.
- Fix the chat floor cropping feature in the memory graph.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.13.1...v1.14.0

## v1.13.1 (2026-02-24)

- Improve the memory graph prompt.
- Improve Luker API documentation

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.13.0...v1.13.1

## v1.13.0 (2026-02-24)

- Allow deleting nodes in graph inspector
- Update default event schema and compression prompt
- Preserve schema fields in compressed rollups
- Show dynamic recall content in last injection view
- Add schema compression rules and thread default filter for memory graph
- Fix regeneration
- Harden app immersive layout
- Fix big backup files issues in APP
- Compute diffs asynchronously for heavy operations.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.12.1...v1.13.0

## v1.12.1 (2026-02-23)

- Fix memory-graph auto compaction.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.12.0...v1.12.1

## v1.12.0 (2026-02-23)

- **Macros 2.0 Migration & Large-Chat Rendering**: Completed the Macros 2.0 engine migration and significantly improved message rendering, batch prepending, and edit performance in large chats.
- **Image & Media Pipeline Expansion**: Added Z.AI GLM-Image and stable-diffusion.cpp backends, generation progress and abort improvements, updated Pollinations APIs, and upgraded background media metadata and sorting.
- **Model, Vector & Compatibility Additions**: Added Claude Opus 4.6, NanoGPT and Moonshot reasoning controls, configurable Gemini thought signatures, vector storage slash commands, and plugin authentication fixes.
- **Upstream SillyTavern Sync**: Integrated upstream SillyTavern updates including pinned recent chats, HTTP Basic Auth fixes, configurable CORS, character update APIs, and improved cross-message search.

<details>
<summary>Detailed changes</summary>

- Improve orchestrator character-scope handling.
- Stay compatible with scripts and plugins that rely on the old timing.
- Fix authentication issues in API preset used by plugins
- Follow upstream SillyTavern at 7ffb28f.

### Highlights
- Improve chat rendering performance in large chats (`printMessages`, batch prepend, edit replacement path).
- Migrate Macros 2.0 core and follow-up runtime/autocomplete fixes.
- Upgrade media pipeline with `/api/image-metadata`, background metadata, and sorting support.
- Expand SD/media capabilities: Z.AI GLM-Image, Pollinations API update, stable-diffusion.cpp backend, better generation progress/abort UX.
- Sync model/provider updates across OpenRouter, NanoGPT, Moonshot, Z.AI, and caption tooling.
- Add vector slash controls and improve World Info command diagnostics.

### Luker-Native Changes
- `b9dc9c278` Add Z.AI GLM-Image model support and sizing rules.
- `917c25564` Add SD generation progress indicator and abort UX improvements.
- `5ae4d365b` Migrate Pollinations image API (auth + response format).
- `f26567c97` Add stable-diffusion.cpp backend support.
- `7befcdf23` Avoid duplicate media append during swipe.
- `d804ee975` Add Minimal Prompt Processing option.
- `a57a1d68b` Add NanoGPT reasoning effort control.
- `33a7eca6d` Add OpenRouter headers for image generation requests.
- `e023ea2b1` Add vector storage slash commands.
- `a2b0cefb2` Add configurable Gemini thought signature injection.
- `c6451e254` Map Moonshot and NanoGPT reasoning controls.
- `b854572e2` Improve World Info slash warnings and duplicate naming.
- `dabd9bd23` / `c8fca6e4f` / `424c118e7` / `17d87e939` Complete Macros 2.0 migration track.
- `564d1d84e` / `c175e43c3` / `e95f192a4` Improve message rendering/edit/index behavior.

### Upstream Sync
- Fix HTTP Basic Auth with colon-containing passwords.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/df0e1256e67276f203bb2dc93ba747bb18df8f26
- Make CORS middleware configurable.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/10e08f0e3df3bd22a00a017db772cd8b0258ecc3
- Prevent accidental chat overwrite when switching characters/groups.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/4e5cb9c44f99f6ecd886a7c4a26defb6b8ed06f6
- Add pinned recent chats.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/1ff98e76f8a80f0d9025b2cc288bab8045c25335
- Preserve user input on tool-call recursion.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/9714374749b0bf1193f10af1b83695ab38147b7c
- Expose character update APIs for extensions.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/ef25a0365014fe7c298e34b207907f390647d0d8
- Guard `isValidImageUrl` for nullish avatar values.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/3efe809d274f71c8b34e58b97255ea1d6a319f57
- Fix NanoGPT Claude cache detection with prefixed IDs.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/4672647293b616ba99a87bfe3dbeeb76d5f3ad7d
- Set HTML `lang` attribute from app locale.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/50e566ee0dde408065d2b05a1c0c0eedb019052e
- Sync OpenRouter providers list.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/300912237d0e53ae3725685b79eccc7b22765bf2
- Add `clearData` option for `clearChat`.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/b64c279473be4b17be16b52caf3ce9dbf65b8eeb
- Improve search parsing and restore cross-message text search.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/3f8acaad4e2ac6251e9b714726eed180c2de7fb7  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/5c62cf4a6ef7d3b73d9ac746c2b08e1ab026e8a9
- Improve welcome screen scroll behavior.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/e5c14af76d4d4d99638414f7a09ad71587549610
- Improve swipe sync guard for macro resolution.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/bee4d9a8183f4aecf326b8d6e2b1d9cfdca96dd3
- Add NanoGPT embeddings support for vector storage.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/5832cb8b07f8e7c62880b77be49b765dccb6fe49
- Add ComfyUI rename UX and style-save default behavior.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/23ba3e5bb2e7aad59d0912b2b026a14052936f1b  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/8e911af031d2ac609b9f6f1acee72810aa5521e4
- Add Claude Opus 4.6 option.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/39c8eb343c279b8e1293caff7c357caa3ba93b07
- Add null matcher optimization for empty queries.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/ad88acc9805a14bf67987f9018b9dd83ff906c27
- Add background metadata population, sort, and thumbnail fixes.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/4550afd4cce9de4129af66495d6e56f35f5381f0  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/788ed3d32cf2f2698ea84f189f70f8df3ba359ed  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/1e49f3d4f84cf855cf7406ff3e146f27427b6ee0  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/266f3ade0effd08a45448f93fda0f54e1fca11aa
- Improve `printMessages` and `getGroupPastChats` performance; replace jQuery AJAX with fetch.  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/2d1a96f91d675c618e7fc9832cda3bea5c2ac8d4  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/68d4da1c83d74a53f77a28ca0e0aae5c26aa9d7b  
  Upstream: https://github.com/SillyTavern/SillyTavern/commit/8a32b72dfea21a678864c561cd74ae3c4caab82e

### Macros 2.0 Upstream Reference Set
- https://github.com/SillyTavern/SillyTavern/commit/e9bedadc0
- https://github.com/SillyTavern/SillyTavern/commit/0dcd9906b
- https://github.com/SillyTavern/SillyTavern/commit/dbc4fe611
- https://github.com/SillyTavern/SillyTavern/commit/81414724b
- https://github.com/SillyTavern/SillyTavern/commit/cd0627bfe
- https://github.com/SillyTavern/SillyTavern/commit/b453fdc5d
- https://github.com/SillyTavern/SillyTavern/commit/e40b31b06
- https://github.com/SillyTavern/SillyTavern/commit/7331dba05
- https://github.com/SillyTavern/SillyTavern/commit/3047045d3
- https://github.com/SillyTavern/SillyTavern/commit/5c2a02a12
- https://github.com/SillyTavern/SillyTavern/commit/f8c373f55
- https://github.com/SillyTavern/SillyTavern/commit/0b529290a
- https://github.com/SillyTavern/SillyTavern/commit/42155eceb
- https://github.com/SillyTavern/SillyTavern/commit/ca60ba148
- https://github.com/SillyTavern/SillyTavern/commit/9ff9d5967
- https://github.com/SillyTavern/SillyTavern/commit/9f4449973
- https://github.com/SillyTavern/SillyTavern/commit/953d9f34c
- https://github.com/SillyTavern/SillyTavern/commit/06b77ec94
- https://github.com/SillyTavern/SillyTavern/commit/26d495f45
- https://github.com/SillyTavern/SillyTavern/commit/6f5032f20
- https://github.com/SillyTavern/SillyTavern/commit/bee4d9a81

</details>

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.11.0...v1.12.0

## v1.11.0 (2026-02-23)

- Add forced updates for conflicting plugins.
- Prompt for lorebook deletion only when it exists during character deletion.
- Fix issues in lorebook analysis during character update

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.10.0...v1.11.0

## v1.10.0 (2026-02-22)

- Add mobile model metadata tooltip
- Clarify descriptions for memory-graph and orchestrator.
- Fix the logic that shows the latest run for memory-graph and orchestrator.
- Fix extension upgrade on APP

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.9.2...v1.10.0

## v1.9.2 (2026-02-22)

- Fix global extension backup and restore.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.9.1...v1.9.2

## v1.9.1 (2026-02-22)

- Avoid losing ephemeral injection prompts.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.9.0...v1.9.1

## v1.9.0 (2026-02-22)

- Fix lorebook activation in some plugins
- Plugins can now reuse prompts from `/inject` command
- Memory graph can now hide early messages
- Improve onboarding SillyTavern data migration.
- Admin can now backup global extensions in Restore & Backup
- Fix admin panel missing
- Add automatic model fetching for the Claude and Vertex endpoints.
- Add custom models for Chat Completions

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.8.2...v1.9.0

## v1.8.2 (2026-02-22)

- Enhance memory graph prompt

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.8.1...v1.8.2

## v1.8.1 (2026-02-22)

- Fix function definitions in the memory graph.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.8.0...v1.8.1

## v1.8.0 (2026-02-21)

- Allow frontend scripts to call the fullscreen API in the app.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.7.0...v1.8.0

## v1.7.0 (2026-02-21)

- Fix error in memory graph
- Add character scope advanced settings in memory graph
- Add generation-related notifications
- Fix patch error related to integrity changes
- Preserve world-info injections in preset-aware requests
- Optimize regex reloading strategy
- Add native immersive fullscreen

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.6.1...v1.7.0

## v1.6.1 (2026-02-20)

- Fix error in memory graph

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.6.0...v1.6.1

## v1.6.0 (2026-02-20)

- Automatically probe for an available port when the app launches.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.5.1...v1.6.0

## v1.5.1 (2026-02-20)

- Avoid snapshots being lost when regenerating.
- Make extension installation more robust.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.5.0...v1.5.1

## v1.5.0 (2026-02-20)

- Fix unexpected reloading of chat
- Add runtime notifications for the app.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.4.0...v1.5.0

## v1.4.0 (2026-02-20)

- Enhance SillyTavern data migration guide.
- Avoid messages disappearing in the app.
- Reuse results from orchestrator and memory graph extensions for the same messages and on regeneration.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.3.1...v1.4.0

## v1.3.1 (2026-02-20)

- Enhance boundary condition handling of regex extension.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.3.0...v1.3.1

## v1.3.0 (2026-02-20)

- Fix error on mobile.
- Admin can now edit config.yaml on admin panel.
- Prevent extensions being lost on mobile app upgrade.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.2.0...v1.3.0

## v1.2.0 (2026-02-20)

- Luker now upgrades automatically via git or downloads the APK once you permit it in the reminder popup.
- You can view frontend logs in Log settings now.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.1.0...v1.2.0

## v1.1.0 (2026-02-20)

- You can now migrate data directly from ST data zip in Backup & Restore settings.
- Backend logs are now available for admin.

**Full Changelog**: https://github.com/funnycups/Luker/compare/v1.0.0...v1.1.0

## v1.0.0 (2026-02-20)

- **Incremental Patch Storage & Card-Scoped Bindings**: Switched core saves and World Info to patch-first updates to save bandwidth and prevent overwrites, decoupled chat completion and API presets, and added portable character-scoped persona and preset bindings.
- **Built-In Authoring & Memory Suite**: Launched Multi-Agent Orchestrator, Memory Graph, Character Editor Assistant, post-replace World Info merge guidance, and World Info activation tracing.
- **Android Client & Mobile Capabilities**: Added Luker Android app support with native file picking, download handling, permission bridges, and in-app extension installation.
- **Multi-User Auth & Backup**: Added GitHub and Discord OAuth sign-in, user storage quotas, and selective category backup and restore.

<details>
<summary>Detailed changes</summary>

### Core optimizations

- Switched major save flows to a patch-first model (RFC 6902), significantly reducing repeated full-file rewrites and network traffic usage.
- Improved incremental save conflict handling and runtime stability.
- Decoupled chat preset and API selection for more flexible model routing.
- Added character-scoped bindings for user personas and presets without polluting global defaults.
- Character-scoped persona/preset bindings are exported and imported together with character cards.
- Added OAuth login support for GitHub and Discord.
- Added per-user storage quota controls and default user quota assignment.

### World info

- Added a traceable World Info activation chain, so you can inspect why an entry was activated and what triggered it.
- World Info writes now follow patch-first incremental updates.

### Built-in features

- Orchestrator (Multi-Agent): supports serial/parallel stages, AI-generated orchestration profiles, character-scoped configuration, profile import/export, and human-readable diff-based approval workflow.
- Memory Graph: improved graph-based memory extraction/linking, iterative recall, partial rebuild for recent turns, character-scoped schema settings, graph import/export for current chat, and better graph presentation.
- Character Editor Assistant: AI-assisted editing for character fields and lorebook content, with diff review, approval, and rollback history.
- During Character Card Replace/Update, a guided panel now asks whether to keep the current worldbook, replace it with the new worldbook, or use the AI to compare the old and new worldbooks and apply an updated version.
- Diff UX has been improved, including a zoomable line-by-line diff view.

### Android app

- Added Android app support for Luker runtime usage.
- Improved WebView interoperability for file/media flows (SAF picker, blob/data download handling, permission bridge).
- Supports extension installation in the Android app.

### Backup & restore

- Added built-in Backup/Restore with selectable data categories.

</details>
