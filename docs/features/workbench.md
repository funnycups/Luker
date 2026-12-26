# Workbench

Workbench is Luker's unified workspace for starter quick configuration, prompt inspection, unified AI troubleshooting and authoring, and embedded visual management for Memory Graph, Multi-Agent Orchestrator, and Image Generation.

## Interface Modes and First-Launch Setup

Workbench provides **Easy** and **Expert** layouts. Switching modes changes only the Workbench layout while preserving all extension settings, presets, character cards, and chat configurations. When your setup differs from all built-in scenarios, **Quick Setup** displays **Custom configuration**.

- **Easy mode** displays a compact top navigation bar with **Quick Setup**, **AI Assistant**, **Change history**, and **API & Presets**. First-run accounts start in **Easy** mode by default.
- **Expert mode** displays the full left navigation rail with **Overview**, **AI Assistant**, **Change history**, **API & Presets**, **Extensions**, **Settings**, and all embedded extension workspaces. Existing accounts stay in **Expert** mode by default.

Switch modes from the **Easy** / **Expert** toggle in the title bar, **Switch to Advanced** or **Advanced mode** in **Quick Setup**, **Switch to Simple mode** in **Overview**, or **Settings → Interface & entry → Interface mode**.

On a new or unconfigured installation, **Choose a starter setup** opens automatically at startup after core system prompts. Select a starter scenario, defaulting to **Long story memory**, and click **Confirm** to apply it immediately, or click **Configure later** to leave extension settings unchanged. Either choice marks onboarding complete for that account.

## Opening Workbench

- Click the Workbench icon in the top bar.
- Open the wand menu next to the message input box and select **Workbench**.
- Click the corner entry pill in the bottom-right corner when **Quick entry style** is set to **Bottom-right floating pill**, displaying the current prompt token count and pending suggestion count.
- Press `Alt+W` to open or collapse the window.
- Click the **AI** button on the Character Card Editor toolbar, World Info panel toolbar, or OpenAI Preset Manager toolbar to open **AI Assistant** directly in focused mode with a **Back** button returning to that drawer.
- Click **Open in Workbench** inside **Extensions → Memory**, **Extensions → Orchestrator**, or **Extensions → Image Generation**, or select **Image Studio** in the wand menu.

Workbench opens as a rounded floating window on desktop and mobile screens. Drag the title bar to move the window, drag the bottom-right corner or the bottom edge on mobile to resize, or double-click / double-tap the title bar to switch between small and large views.

## Tabs

### Quick Setup

Available in **Easy** mode as the default landing tab for one-click starter configurations and per-feature controls.

- **Status and setup health checks** — displays which scenario matches your settings or **Custom configuration** when customized. The health bar checks main chat API availability, links to **API & Presets** when the global auxiliary model follows main chat, surfaces an **Enable function calling** action when active features require tool calls, and displays per-extension health alerts linking directly to the affected settings.
- **Scenario setups** — one-click cards that configure Memory Graph, Web Search, AI Illustration, Orchestration, and **Function calling** together in a single undoable transaction with automatic rollback on save failure:
  - **Long story memory** — recommended default; sets Memory Graph to **Balanced** and other helpers to **Off**.
  - **Memory + status-bar strip** — sets Memory Graph to **Balanced** and switches **Tag filter** to **Strip thinking & status bars**.
  - **Pure chat** — sets Memory Graph, Web Search, AI Illustration, and Orchestration to **Off**.
  - **Web Research** — enables **Web Search → Free (no key)** and **Function calling**, with other helpers **Off**.
  - **Illustrated story** — pairs **Memory Graph → Balanced** with **AI Illustration → Auto illustrate**.
  - **Director orchestration + tools** — activates **Orchestration → Director + Memory**, hands Memory Graph tasks over to Orchestration, and enables **Web Search → Free (no key)** alongside **AI Illustration → Auto illustrate**.
- **Feature quick controls** — live tier cards for each registered extension:
  - **Memory Graph** — switch between **Off**, **Thrifty**, **Balanced**, and **Fine** tiers, adjust **Tag filter** across **Only strip thinking**, **Strip thinking & status bars**, and **No tag filter**, or jump to the workspace via **Open Memory Graph**. Displays **Managed by orchestration** when Director orchestration runs memory tasks.
  - **Orchestration** — switch between **Off**, **Light guide**, **Director (Standard)**, and **Director + Memory**, or jump to the workspace with **Open Orchestration**. Selecting **Director + Memory** hands Memory Graph's background extraction, compression, and recall over to Orchestration; switching away restores Memory Graph's prior switches. When a custom Director profile overlaps with standalone Memory Graph tasks, an inline alert provides **Hand off to Orchestration**.
  - **Web Search** — switch between **Off**, **Free (no key)**, and **API key search**, resolve missing key or instance URL warnings inline, or open the drawer via **Open Web Search**.
  - **AI Illustration** — switch between **Off**, **Manual studio**, and **Auto illustrate**, resolve legacy trigger warnings inline, or launch the studio via **Open Drawing Studio**.

Every quick card provides **Open detailed settings** to open that extension's full settings screen in focused view with a **Back** button returning to **Quick Setup**.

### Overview

Displays a token breakdown of the latest prompt across preset, character card, world books, memory graph, and chat history, alongside local rule-based **Suggestions**, status cards for every registered workspace, and a **Switch to Simple mode** link in the header.

![Workbench Overview](/images/workbench/01-overview.png)

Local suggestions check memory graph, orchestration, preset, and character card data locally without calling an AI model. Each suggestion lists the metrics behind it and offers a direct action to inspect the issue or open **AI Assistant** with context prefilled.

### AI Assistant

Available in both **Easy** and **Expert** modes, **AI Assistant** is Luker's unified agent for troubleshooting, live page inspection, character card and world book authoring, preset creation and adaptation, and subsystem tuning in one continuous conversation.

![Workbench AI Assistant](/images/workbench/02-ai-assistant.png)

#### Troubleshooting & Live Page Diagnostics

- **On-demand local & runtime inspection** — reads recent request payloads and metadata, prompt token breakdowns, World Info activation and rejection traces, frontend and server logs, Luker documentation, and core or installed extension scripts on demand.
- **Prompt dry-run simulation** — runs a live dry-run prompt assembly and World Info activation scan against the active chat and writes full inspection payloads to session scratch space so the agent can examine exact token distribution and triggered entries.
- **Isolated regex testing** — evaluates regex scripts and draft patterns inside an isolated background worker thread against sample text or specific chat floors with macro preprocessing applied.
- **Live browser page inspection & operation** — inspects open dialogs, controls, and accessibility state on the active page, operates controls with visible on-screen feedback, evaluates live page state, and captures viewport or element screenshots when the active model supports image input.

#### Character Card & World Book Authoring, Web Research & Post-Replace Merge

- **One-click panel launch** — click the **AI** button on the Character Card Editor toolbar or the World Info panel toolbar to open **AI Assistant** focused on the active card or selected world book.
- **Full card & lorebook authoring** — creates and batch-edits character card fields, alternate greetings, character-bound presets, scoped regex scripts, and bound or global world books while keeping CardApp narrative content inside bound world books.
- **Built-in web research** — searches the web and fetches full readable wiki or reference pages through the built-in web search tool to gather canon and fandom lore before drafting character sheets or world books.
- **Guided post-replace world book merge** — when replacing an existing character card whose world book differs from the incoming version, click **Merge in AI Assistant** in the post-replace dialog to stage both versions in **AI Assistant**, inspect exact diffs, and merge customized entries into the updated book.

#### Chat Completion Preset Authoring, Reference Comparison & Skill Extraction

- **Direct preset entry** — click the **AI** button in the OpenAI Preset Manager toolbar or ask from **AI Assistant** directly.
- **Full preset & prompt-order editing** — edits sampling parameters, reasoning settings, prompt entries, and prompt ordering across both global presets and character-bound presets.
- **Comparison, adaptation & skill extraction** — compares presets side by side against a reference preset, adapts full roleplay presets into streamlined background or tool-calling presets, and extracts long rule sections into on-demand skills.

#### Subsystems & Persistent State Tuning

- **Persistent states** — inspects and edits global state, character state, chat state, per-floor state, and preset state across built-in and third-party extension namespaces.
- **Memory Graph** — tunes memory types, record items, extraction and recall rules, and directly inspects or repairs graph nodes and relationships in the active chat.
- **Multi-Agent Orchestrator** — edits Spec, Single Agent, Agenda, Loop, and Director flows, agent prompts, model bindings, skills, and custom tools, and diagnoses slow or failing run traces.
- **Image Generation** — edits illustration presets, exploration prompts, ComfyUI workflows, and Character Archive profiles.

#### Live Sync, Non-Destructive Undo, Context Compaction & Extensibility

- **Immediate live refresh** — changes applied by **AI Assistant** update the open character card, world book editor, preset manager, chat state, Memory Graph, and extension settings live without reloading the page.
- **Inline diff cards & three-way Undo** — every turn that writes persistent changes renders a collapsible line-by-line unified diff card and an **Undo** button beneath the reply. Undo reverts only that turn's changes across page reloads and separate sessions while keeping newer independent edits intact, and reports exact conflicting lines without overwriting when the same line was modified afterward.
- **Image attachments & branching** — attach screenshots or reference images via **Attach images**, clipboard paste, or drag-and-drop; edit an earlier message into a new branch or branch from any reply while preserving the original conversation.
- **Context budget & compaction** — the header displays a live context-usage ring and a **Compact context now** button. When conversation context approaches the active model's window or hits context overflow, **AI Assistant** compacts older tool exchanges into a checkpoint summary with an expandable summary divider while keeping the full history readable in the transcript.
- **Custom tools & skills** — extend **AI Assistant** with custom JavaScript tools in **Settings → Custom tools** and reusable workflows in **Settings → Skills**.

### Change history

At the top of the page, **Config snapshot backups** lets you save named server-backed configuration snapshots with **Save snapshot**, import sanitized JSON snapshots with **Import backup**, export any snapshot to JSON, or restore a snapshot in place with **Restore** while keeping local API keys, endpoint addresses, and connection profiles intact. Workbench creates automatic pre-change safety snapshots before applying a scenario setup, applying a preset pack, or restoring another snapshot.

Below snapshots, **Change history** lists changes applied from **Quick Setup**, **Feature quick controls**, **AI Assistant**, and suggestion actions, filterable by category. Entries from **AI Assistant**, **Quick Setup**, and quick controls support individual Undo across page reloads while preserving newer independent edits. In **Easy** mode, the toolbar also provides **Restore recommended setup** to switch to **Long story memory** with all other helpers off while recording the change in history.

![Workbench Change history](/images/workbench/04-change-history.png)

### Preset packs

Click **Preset packs** from **Quick Setup**, **Overview**, or **Settings** — or click **Preset pack** inside Memory Graph, Multi-Agent Orchestrator, Web Search, or Image Generation settings — to open the unified **Preset Packs** dialog:

- **Library** — browse saved server-backed packs filtered by scope, apply a pack with automatic pre-change backup and rollback protection, export it as `.json`, or delete it with two-step confirmation.
- **Import** — drag-and-drop, pick a `.json` file, or paste pack JSON to preview modules, bundled feature presets, and stripped-field notices before saving or clicking **Apply now**. Dropping a full bundle inside a single-module entry extracts only that module and its referenced presets; colliding bundled preset names are saved under distinct names and remapped automatically.
- **Export** — package a **Full bundle** or an individual module with metadata, tags, and referenced custom feature presets while stripping API keys, backend URLs, local connection bindings, and executable custom tools.

### Memory graph

Embeds the full Memory Lens workspace directly inside Workbench:

- **Graph** — interactive relationship web and chronological layout with node/relation filters and a detail inspector.
- **Timeline** — chronological story view grouped by summary tiers.
- **Data table** — tabular view with inline field editing.
- **Memory structure** — type and field editor, starter templates, import/export, persistent injection controls, and tag filtering.
- **Settings** — extraction cadence and built-in floor hiding presets, LLM or RAG recall, compression, and token trace.

### Unsaved changes indicators

When a workspace has unsaved edits—such as Memory Graph settings or structure, Orchestration flow drafts, or Character Archive edits—Workbench highlights the save bar inside the view, marks the sub-tab and left-rail workspace tab with an amber indicator, displays an unsaved state on the collapsed pill, and shows a non-blocking reminder with a quick jump-back button when switching tabs or collapsing the window.

### Orchestration

Embeds the full Orchestra Lens workspace directly inside Workbench:

- **Flow** — visual workflow graph across **Pipeline** (Spec), **Single assistant** (Single Agent), **Dispatch** (Agenda), **Research loop** (Loop), and **Director team** (Director) modes; select any agent to inspect or edit its role prompt, task template, model, and tools.
- **Run** — live and recent run trace with step timeline, tool arguments and results, final output, JSON trace export, and one-click AI diagnosis.
- **History** — past runs recorded in this browser.
- **Stats** — per-agent duration and error breakdown with one-click bottleneck diagnosis.
- **Setup** — preset library management, global vs. character scope switching, skill management, and custom tools.
- **Settings** — execution mode, shared runtime limits, and injection position and depth.
- **Notes** — open and closed plot threads for the current chat.

### Image Generation

Embeds the Image Generation workspace directly inside Workbench:

- **Image Studio** — conversational workspace for free image generation and source image editing, with visual review, session branching, gallery history, and single-image regeneration.
- **Character Archive** — global library of plain-text character descriptions and labeled reference images, with **AI Profile Builder** and **Refine with AI** conversational authoring alongside manual editing.
- **Run Traces** — live and recent illustration and exploration run traces with round timelines, prompts, JSON export, and one-click AI diagnosis.

### API & Presets

Manage your main chat connection, global background auxiliary model, saved connection profiles, and clean feature presets in real-time sync with Connection Manager.

- **Quick assignment** — set the **Main chat connection** or switch to **Unbound (use current manual connection)**, choose the **Global auxiliary model** or **Follow current main chat model**, and select the **Global auxiliary feature preset** across official built-in defaults, **Follow active main preset**, or any saved preset. Expand **Per-feature overrides** to assign models and presets individually for registered extension AI slots, **Workbench AI**, and **CardApp Studio**.
- **Saved connections** — filter saved profiles across **All**, **Chat**, **Embedding**, and **Rerank**, jump to the full drawer with **Open Connection Manager** or **Edit in Connection Manager**, or remove a profile with **Delete** while clearing references in extension and Workbench slots. Click **Add connection** to create a **Chat**, **Embedding**, or **Rerank** profile inline, probe available models via **Fetch models** with **Cancel** support and **Filter models…** search, and—for chat connections—choose **Set as main chat**, **Set as global auxiliary**, or **Save without assigning** under **Assign after saving**.
- **Feature presets** — click **View** to open **Built-in plugin-only** or **Built-in agent-director** in the read-only viewer, click **Import to preset library** to save an editable copy, or click **Derive from an existing preset** to build a feature preset from an existing preset. Click **Upload local .json** to import a JSON preset file up to 2 MiB, or click **Import from link** to fetch a direct `.json` URL or GitHub file link; connection credentials are stripped automatically, and imported presets appear immediately in your preset library.

### Settings

Configure the AI connection, generation preset, skills, custom tools, window behavior, and local suggestion rules for Workbench.

![Workbench Settings](/images/workbench/05-settings.png)

- **Interface & entry** — choose **Interface mode** between **Easy** and **Expert**, and select **Quick entry style** between **Top bar icon**, **Bottom-right floating pill**, and **Wand menu and shortcut only** with immediate effect.
- **AI used inside Workbench** — shows **Global auxiliary model source** with a link to **Manage in API Settings**, configures the **Shared** connection profile and generation preset (defaulting to **Default (Built-in plugin-only)**), and lets you override **AI Assistant** individually or verify connectivity with **Test default**. **View built-in plugin-only** and **Derive from an existing preset** inspect or derive clean tool-calling presets directly.
- **Prompts** — inspect the full assembled system prompt currently active for **AI Assistant**.
- **AI Assistant** — optionally supply a **Custom system prompt override**, or leave it empty to always use the live built-in system prompt.
- **Skills** — manage which skills **AI Assistant** loads using interactive skill chips. The wildcard `*` loads all Workbench-scoped skills by default; add global skills explicitly, click a chip to deny a skill, or click **Manage skills...** to open the unified Skill Manager directly on the **Workbench** scope.
- **Custom tools** — enable, disable, edit, or delete user-defined tools mounted alongside built-in **AI Assistant** tools. Ships preloaded with a built-in **Web Search & Page Reader** tool powered by Luker's Search Tools extension, plus **Add custom tool** with a syntax-highlighted CodeMirror JavaScript editor and **Restore built-in example tools**. Also lists tools registered programmatically by installed extensions.
- **Window** — choose **Workbench default size** (`Small window` / `Large window`), configure the shared **Run panel** auto-open toggle and **Run panel default size**, control **Background system notifications** for **AI Assistant** and **Image Studio** when **Generation Complete Notification** is enabled in User Settings while always showing in-app completion notices with one-click session jump-back, set the `Alt+W` shortcut, or reset both windows' desktop and mobile positions immediately.
- **Suggestions** — enable or disable individual local check rules.

## Automatic Performance Monitoring

Luker monitors page responsiveness across browsers, desktop, Android, iOS, and HarmonyOS. It watches for event-handler blocking, sustained long frames, abnormal page node growth, critical system memory pressure, and recovered page renderer exits. After repeated renderer exits within a short window, automatic reloads pause.

When an issue crosses alert thresholds, a single centered alert dialog opens with preliminary clues and action buttons:

- **Investigate in Workbench** — captures a short performance snapshot when supported for live frontend lag alerts, with a **Skip sampling and continue** option, then opens a new **AI Assistant** session with the captured report. When an AI connection is ready, the investigation prompt sends immediately; when no connection is configured yet, **AI Assistant** opens with the prompt prefilled as a draft and prompts you to select a connection in **API & Presets** before sending.
- **Export diagnostics bundle** — downloads a diagnostics bundle when Workbench is unavailable or after a renderer recovery event.
- **View full performance summary** — expands the collected performance summary inside the alert dialog when Workbench is unavailable.
- **Mute for this session** — silences further performance alerts until the next reload.
- **Close** — dismisses the alert dialog.

Inside **AI Assistant**, the investigation begins with read-only inspection of event hotspots, long frames, page node trends, slow regex statistics, short profiling samples, and native memory or renderer-exit records. **AI Assistant** presents the root cause and proposed fix for your confirmation before modifying extensions, scripts, presets, or settings. After you approve and apply a fix, **AI Assistant** captures a fresh performance snapshot to verify the result.

## Related pages

- [Memory Graph](/features/memory-graph) — long-term memory extraction, recall, and structure
- [Multi-Agent Orchestration](/features/orchestrator/) — workflow modes, presets, and skills
- [CardApp Studio](/features/cardapp/studio) — full-screen IDE for building interactive CardApps
- [Skills](/features/skills/) — authoring and managing reusable skills across global, workbench, preset, orchestration, and character scopes
- [Image Generation & AI Illustration](/features/image-generation) — image backends, reference images, character archive, and Studio workflows
- [Workbench Extension API](/development/extension-api/workbench) — register custom workspaces, agent tools, Overview providers, and suggestion rules
