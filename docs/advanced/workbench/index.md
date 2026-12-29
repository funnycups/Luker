# Workbench

::: tip What Workbench Does
Workbench is Luker's unified workspace—combining one-click starter setups, prompt token breakdowns, cross-reload Undo and snapshot backups, centralized API and preset assignment, embedded visual workspaces for Memory Graph, Orchestration, and Image Generation, plus the built-in [AI Assistant](/advanced/workbench/ai-assistant).
:::

::: quick
## Step 1: Open Workbench {#quick-open}

Open Workbench from anywhere in Luker:

- Press `Alt+W`, click **Workbench** in the top bar, or open the wand menu next to the chat input box and click **Workbench**.
- Inside **Extensions → Memory**, **Extensions → Orchestrator**, or **Extensions → Image Generation**, click **Open in Workbench** to jump straight to that workspace.

Use the **Easy** / **Expert** toggle in the Workbench title bar anytime to switch between the compact beginner navigation bar and the full left-rail workspace view. To diagnose issues or edit cards, world books, presets, Memory Graph, Orchestration, or Skills in natural language, open the **AI Assistant** tab (see [AI Assistant](/advanced/workbench/ai-assistant)).

![Workbench Overview showing prompt token breakdown, local suggestions, and workspace cards](/images/workbench/01-overview.png)

## Step 2: Apply a One-Click Starter Setup (Optional) {#quick-wizard}

1. Switch the title bar toggle to **Easy** and stay on **Quick Setup** (first-run installations also display **Choose a starter setup** automatically).
2. If a yellow health banner appears—such as **Function calling is off**—click its inline action button (**Enable function calling**) right in the banner.
3. Click **Apply** on a starter scenario card matching your workflow—such as **Long story memory**, **Memory + status-bar strip**, **Illustrated story**, or **Director orchestration + tools**.

![Workbench Quick Setup showing health check banner and one-click scenario cards](/images/workbench/03-quick-setup.png)

4. Fine-tune individual extension tiers below under **Feature quick controls**. Every change is undoable in **Change history**.

## Step 3: Configure Shared API Connection and Built-in Preset {#quick-ai-setup}

1. Confirm at least one chat connection profile is saved under **API Connections → Connection Profile → Chat** (see [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles)), or click **API & Presets → Add connection** inside Workbench to save one inline.
2. Open **Workbench → Settings** and scroll to **AI used inside Workbench**.
3. Under **Shared**, select your saved **Connection profile** and leave **Generation preset** on **Default (Built-in plugin-only)** so tool calling stays clean. Switch to **Follow active main preset** or click **Derive from an existing preset** only when specific prompt rules are required.
4. Click **Test default** in the top-right corner of the section and confirm the connection check succeeds.

![Workbench Settings showing Shared connection profile and Default Built-in plugin-only preset](/images/workbench/05-settings.png)

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so embedded plugins read the same cleaned history. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 5: Save Snapshots and Undo Changes Anytime {#quick-changes}

1. Open **Change history** inside Workbench to view recorded edits from **Quick Setup**, **Feature quick controls**, **AI Assistant**, and local suggestions.
2. Click **Save snapshot** under **Config snapshot backups** before large configuration changes, filter recorded edits by category, or click **Undo** on any individual entry across page reloads while preserving newer independent edits.

![Workbench Change history showing snapshot backups and individual Undo controls](/images/workbench/04-change-history.png)

3. Ready to diagnose prompt budgets, trace World Info misses, or edit assets in natural language? Continue to [AI Assistant](/advanced/workbench/ai-assistant).
:::

::: full
## Interface Modes and First-Launch Setup

Workbench provides **Easy** and **Expert** layouts. Switching modes changes only the Workbench chrome while keeping all extension settings, presets, character cards, and chat configurations intact. When your setup differs from all built-in scenarios, **Quick Setup** displays **Custom configuration**.

- **Easy mode** displays a compact top navigation bar with **Quick Setup**, **AI Assistant**, **Change history**, and **API & Presets**. First-run accounts start in **Easy** mode by default.
- **Expert mode** displays the full left navigation rail with **Overview**, **AI Assistant**, **Change history**, **API & Presets**, **Extensions**, **Settings**, and all embedded extension workspaces. Existing accounts stay in **Expert** mode by default.

Switch modes from the **Easy** / **Expert** toggle in the title bar, **Switch to Advanced** or **Advanced mode** in **Quick Setup**, **Switch to Simple mode** in **Overview**, or **Settings → Interface & entry → Interface mode**.

On a new or unconfigured installation, **Choose a starter setup** opens automatically at startup after core system prompts. Select a starter scenario—defaulting to **Long story memory**—and click **Confirm** to apply it immediately, or click **Configure later** to leave extension settings unchanged. Either choice marks onboarding complete for that account.

## Entry Points

- **Top bar**: click the **Workbench** entry in the top navigation bar.
- **Keyboard shortcut**: press `Alt+W` to open or collapse Workbench from anywhere.
- **Wand menu**: open the wand menu next to the chat input box and click **Workbench** (or **Image Studio** to jump directly to image generation).
- **Floating pill**: when **Quick entry style** is set to **Bottom-right floating pill**, click the corner pill showing live prompt token usage and pending suggestion count.
- **Extension drawers**: click **Open in Workbench** inside **Extensions → Memory**, **Extensions → Orchestrator**, or **Extensions → Image Generation**.
- **Direct AI Assistant triggers**: open focused **AI Assistant** sessions from panel-toolbar **AI** buttons (Character Card Editor, World Info, **Presets** drawer) or from the floating **Run panel**; see [AI Assistant](/advanced/workbench/ai-assistant).

Workbench opens as a rounded floating window on desktop and mobile screens. Drag the title bar to move the window, drag the bottom-right corner or mobile bottom edge to resize, or double-click / double-tap the title bar to toggle between small and large views.

## Tabs

### Quick Setup

Available in **Easy** mode as the default landing tab for health checks, one-click starter scenarios, and per-feature quick controls.

![Workbench Quick Setup showing health banner and one-click scenarios](/images/workbench/03-quick-setup.png)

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

Displays a token breakdown of the latest prompt across preset, character card, world books, memory graph, and chat history with a **Recalculate** button, alongside local rule-based **Suggestions** (such as duplicate preset entries, oversized contexts, or overlapping settings), status cards for every registered workspace with **Ask AI** shortcuts, and a **Switch to Simple mode** link in the header.

![Workbench Overview](/images/workbench/01-overview.png)

Local suggestions inspect memory graph, orchestration, preset, and character card data locally using built-in rules. Each suggestion lists the metrics behind it and provides **Have the AI look** to open [AI Assistant](/advanced/workbench/ai-assistant) with context prefilled, or **Ignore** to dismiss it.

### AI Assistant

Available in both **Easy** and **Expert** modes, **AI Assistant** inspects live runtime state, runs dry-run prompt and isolated regex diagnostics, and edits character cards, world books, presets, regex scripts, Memory Graph, Orchestrator flows, and Skills with line-level diffs and cross-reload Undo. See the dedicated [AI Assistant](/advanced/workbench/ai-assistant) guide for full capabilities, direct panel triggers, and copyable prompt recipes.

### Change history

At the top of the page, **Config snapshot backups** lets you save named server-backed configuration snapshots with **Save snapshot**, import sanitized JSON snapshots with **Import backup**, export any snapshot to JSON, or restore a snapshot in place with **Restore** while keeping local API keys, endpoint addresses, and connection profiles intact. Workbench creates automatic pre-change safety snapshots before applying a scenario setup, applying a preset pack, or restoring another snapshot.

Below snapshots, **Change history** lists server-backed changes applied from **Quick Setup**, **Feature quick controls**, **AI Assistant**, **CLI**, **MCP**, and suggestion actions, filterable by category (**All**, **Memory graph**, **Image Generation**, **AI Assistant**, **CLI**, **MCP**, **Quick Setup**). Entries update live across browsers and devices and support individual **Undo** while preserving newer independent edits. In **Easy** mode, the toolbar also provides **Restore recommended setup** to switch to **Long story memory** with all other helpers off while recording the change in history.

![Workbench Change history showing snapshot backups and per-change Undo buttons](/images/workbench/04-change-history.png)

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
- **History** — past runs saved on the server across browsers and devices.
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

Configure the interface layout, shared AI connection and generation preset, skills, custom tools, window behavior, and local suggestion rules for Workbench.

![Workbench Settings showing Shared connection profile, Default Built-in plugin-only preset, and individual overrides](/images/workbench/05-settings.png)

- **Interface & entry** — choose **Interface mode** between **Easy** and **Expert**, and select **Quick entry style** between **Top bar icon**, **Bottom-right floating pill**, and **Wand menu and shortcut only** with immediate effect.
- **AI used inside Workbench** — shows **Global auxiliary model source** with a link to **Manage in API Settings**, configures the **Shared** connection profile and generation preset (defaulting to **Default (Built-in plugin-only)**), and lets you expand **Set individually** to override **AI Assistant** with a **Current source** summary or verify connectivity with **Test default**. **View built-in plugin-only** and **Derive from an existing preset** inspect or derive clean tool-calling presets directly.
- **Prompts** — inspect the full assembled system prompt currently active for **AI Assistant**.
- **AI Assistant** — optionally supply a **Custom system prompt override**, or leave it empty to use the live built-in system prompt.
- **Skills** — manage which skills **AI Assistant** loads using interactive skill chips. The wildcard `*` loads all Workbench-scoped skills by default; add global skills explicitly, click a chip to deny a skill, or click **Manage skills...** to open the unified Skill Manager directly on the **Workbench** scope.
- **Custom tools** — enable, disable, edit, or delete user-defined tools mounted alongside built-in **AI Assistant** tools. Ships preloaded with a built-in **Web Search & Page Reader** tool powered by Luker's Search Tools extension, plus **Add custom tool** with a syntax-highlighted CodeMirror JavaScript editor and **Restore built-in example tools**. Also lists tools registered programmatically by installed extensions.
- **Window** — choose **Workbench default size** (`Small window` / `Large window`), configure the shared **Run panel** auto-open toggle and **Run panel default size**, control **Background system notifications** for **AI Assistant** and **Image Studio** when **Generation Complete Notification** is enabled in User Settings while showing in-app completion notices with one-click session jump-back, set the `Alt+W` shortcut, or reset both windows' desktop and mobile positions immediately.
- **Suggestions** — enable or disable individual local check rules.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) or via **Workbench → API & Presets → Add connection** before selecting them in **Settings → AI used inside Workbench** or any embedded extension workspace.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for **AI Assistant** and utility workspaces so tool calls remain clean and predictable; switch to **Follow active main preset** or click **Derive from an existing preset** only when specific model or prompt rules are required.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so embedded plugins read cleaned history automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the relevant message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so plugin requests receive the same cleaned text.

## Automatic Performance Monitoring

Luker monitors page responsiveness across browsers, desktop, Android, iOS, and HarmonyOS. It watches for event-handler blocking, sustained long frames, critical system memory pressure, and recovered page renderer exits. After repeated renderer exits within a short window, automatic reloads pause.

When an issue crosses alert thresholds, a single centered alert dialog opens with preliminary clues and action buttons:

- **Investigate in Workbench** — captures a short performance snapshot when supported for live frontend lag alerts, with a **Skip sampling and continue** option, then opens a new **AI Assistant** session with the captured report. When an AI connection is ready, the investigation prompt sends immediately; when no connection is configured yet, **AI Assistant** opens with the prompt prefilled as a draft and prompts you to select a connection in **API & Presets** before sending.
- **Export diagnostics bundle** — downloads a diagnostics bundle when Workbench is unavailable or after a renderer recovery event.
- **View full performance summary** — expands the collected performance summary inside the alert dialog when Workbench is unavailable.
- **Mute for this session** — silences further performance alerts until the next reload.
- **Close** — dismisses the alert dialog.

Inside **AI Assistant**, the investigation begins with read-only inspection of event hotspots, long frames, page node trends, slow regex statistics, short profiling samples, and native memory or renderer-exit records. **AI Assistant** presents the root cause and proposed fix for your confirmation before modifying extensions, scripts, presets, or settings. After you approve and apply a fix, **AI Assistant** captures a fresh performance snapshot to verify the result.

## Related pages

- [AI Assistant](/advanced/workbench/ai-assistant) — live runtime diagnosis, natural-language authoring across Luker assets, copyable prompt recipes, and diff-backed Undo
- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for Workbench and background plugins
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Memory Graph](/advanced/memory-graph) — long-term memory extraction, recall, and structure
- [Multi-Agent Orchestration](/advanced/orchestrator/) — workflow modes, presets, and skills
- [CardApp Studio](/advanced/cardapp/studio) — full-screen IDE for building interactive CardApps
- [Skills](/advanced/skills/) — authoring and managing reusable skills across global, workbench, preset, orchestration, and character scopes
- [Image Generation & AI Illustration](/extensions/image-generation) — image backends, reference images, character archive, and Studio workflows
- [Workbench Extension API](/development/extension-api/workbench) — register custom workspaces, agent tools, Overview providers, and suggestion rules
:::
