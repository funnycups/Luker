# Workbench

Workbench is Luker's unified workspace for starter quick configuration, prompt inspection, diagnostics with approval-based fixes, visualizing Memory Graph, Orchestrator, and Image Generation activity, and tuning presets, character cards, world books, memory graph config, memory graph content, orchestration profiles, and image generation profiles with AI.

## Interface Modes and First-Launch Setup

Workbench provides **Easy** and **Expert** layouts. Switching modes updates only the Workbench layout and preserves every extension setting, preset, character card, and chat configuration. When your current setup differs from all built-in scenarios, Workbench displays **Custom configuration** in **Quick Setup**.

- **Easy mode** opens a compact top navigation bar with **Quick Setup**, **Q&A**, **Change history**, and **API & Presets**. First-run accounts start in **Easy** mode by default.
- **Expert mode** displays the full left navigation rail with **Overview**, **Q&A**, **AI iteration**, **Change history**, **API & Presets**, **Extensions**, **Settings**, and all embedded extension workspaces. Existing accounts stay in **Expert** mode by default.

Switch between modes using the **Easy** / **Expert** switch in the title bar, from the **Quick Setup** header via **Switch to Advanced** or **Advanced mode**, from the **Overview** header via **Switch to Simple mode**, or under **Settings → Interface & entry → Interface mode**.

On a new or unconfigured installation, **Choose a starter setup** opens automatically at startup after core system prompts. Select a starter scenario, defaulting to **Long story memory**, and click **Confirm** to apply it immediately, or click **Configure later** to leave extension settings unchanged. Either choice marks onboarding complete for that account. If any quick-configurable extension is already active at startup, the prompt stays hidden.

## Opening Workbench

- Click the Workbench icon in the top bar.
- Click the wand menu next to the message input box and select **Workbench**.
- Click the corner entry pill in the bottom-right corner when **Quick entry style** is set to **Bottom-right floating pill**, displaying the current prompt token count and pending suggestion count.
- Press `Alt+W` to open or collapse the window.
- Click **Open in Workbench** inside **Extensions → Memory**, **Extensions → Orchestrator**, or **Extensions → Image Generation**, or select **Image Studio** in the wand menu.

Workbench opens as a rounded floating window on both desktop and narrow mobile screens (`<= 640px`). Drag the title bar to move the floating window, drag the bottom-right corner (or the bottom edge on mobile) to resize, or double-click / double-tap the title bar (or click Maximize) to switch between small and large views.

## Tabs

### Quick Setup

Available in **Easy** mode as the default landing tab for one-click starter configurations and per-feature controls.

- **Status and setup health checks** — shows which scenario currently matches your settings or **Custom configuration** when fine-tuned. The health bar checks whether a main chat API is selected, notes when the global auxiliary model follows main chat with a link to **API & Presets**, warns if active features require **Function calling** with a one-click **Enable function calling** button, and surfaces per-extension health alerts linking straight to the affected extension's settings.
- **Scenario setups** — one-click cards that configure Memory Graph, Web Search, AI Illustration, Orchestration, and **Function calling** together in a single undoable transaction with automatic rollback if saving fails:
  - **Long story memory** — recommended default; turns Memory Graph to **Balanced** and sets other helpers to **Off**.
  - **Memory + status-bar strip** — sets Memory Graph to **Balanced** and switches **Tag filter** to **Strip thinking & status bars**.
  - **Pure chat** — sets Memory Graph, Web Search, AI Illustration, and Orchestration to **Off** for lightweight conversation.
  - **Web Research** — enables **Web Search → Free (no key)** and **Function calling**, with other helpers **Off**.
  - **Illustrated story** — pairs **Memory Graph → Balanced** with **AI Illustration → Auto illustrate**.
  - **Director orchestration + tools** — activates **Orchestration → Director + Memory**, hands Memory Graph over to Orchestration, and enables **Web Search → Free (no key)** alongside **AI Illustration → Auto illustrate**.
- **Feature quick controls** — live tier cards built from each registered extension:
  - **Memory Graph** — switch between **Off**, **Thrifty**, **Balanced**, and **Fine** tiers, adjust **Tag filter** across **Only strip thinking**, **Strip thinking & status bars**, and **No tag filter**, or open the workspace via **Open Memory Graph**. Displays **Managed by orchestration** when Director orchestration runs memory tasks.
  - **Orchestration** — switch between **Off**, **Light guide**, **Director (Standard)**, and **Director + Memory**, or jump to the workspace with **Open Orchestration**. Selecting **Director + Memory** automatically hands Memory Graph's background extraction, compression, and recall over to Orchestration; switching away restores Memory Graph's prior switches. When a custom Director profile runs memory subagents alongside standalone Memory Graph tasks, an inline alert provides **Hand off to Orchestration** to resolve the overlap in one click.
  - **Web Search** — switch between **Off**, **Free (no key)**, and **API key search**, resolve missing API key or SearXNG instance URL warnings in place, or open the drawer via **Open Web Search**.
  - **AI Illustration** — switch between **Off**, **Manual studio**, and **Auto illustrate**, resolve legacy trigger warnings in place, or launch the studio via **Open Drawing Studio**.

Every quick card also provides **Open detailed settings**, opening that extension's full settings screen in focused view with a **Back** button in the title bar returning to **Quick Setup**.

### Overview

Shows a token breakdown of the latest prompt across preset, character card, world books, memory graph, and chat history, alongside local rule-based **Suggestions**, status cards for every registered workbench, and a **Switch to Simple mode** link in the header.

![Workbench Overview](/images/workbench/01-overview.png)

Local suggestions check memory graph, orchestration, preset, and character card data on your device without calling an AI model. Each suggestion explains the numbers behind it and provides an action button to inspect or jump straight to the relevant AI editor.

### Q&A

A diagnostic and configuration assistant available in both **Easy** and **Expert** modes. Ask questions in natural language—for example why a reply was written a certain way, why a request failed, which part consumes the most tokens, or how to tune an extension for a specific goal.

![Workbench Q&A](/images/workbench/02-qa.png)

Q&A inspects local data on demand: recent chat floors, character card, bound world books, chat completion preset, prompt token breakdown, request inspector history, frontend logs, server logs, memory graph, orchestration records, and built-in Luker documentation. API keys and endpoint addresses are redacted before anything leaves your device, and **Show me before sending to the AI** lets you review the overview first. You can attach images via **Attach images**, clipboard paste, or drag-and-drop; attached images remain in multi-turn context, copy independently when branching, and are removed automatically when deleting a conversation. You can edit an earlier question in a new branch or branch from any answer.

When an answer calls for configuration changes, Q&A presents a **Proposed changes** card directly beneath the reply. Proposals can switch a **Scenario setup**, adjust a registered feature quick tier, option, or ignore-tags rule, update a **Chat completion** parameter such as **Function calling**, streaming, **Request Model Reasoning**, temperature, max response length, or context size, reassign background or Workbench **AI connection** and **Generation preset** slots, or toggle regex scripts, world book entries, keyword additions, and active preset prompt entries. Review the checked items, before/after diffs, and reasons, then click **Apply selected** to apply changes. Applied cards display **Applied** with an inline **Undo** button that works after reopening the session or reloading the page.

### AI iteration

A single conversational workspace for editing Luker artifacts with diff review and rollback. Choose what to edit at the top:

- **Memory graph config** — add, edit, reorder, or remove memory types, record items, extraction rules, and injection settings, either globally or for the active character.
- **Memory graph content** — inspect and repair nodes, fields, and relationships in the current chat's graph.
- **Orchestration** — tune Spec, Agenda, Loop, and Director profiles, test changes with simulation, diagnose slow or failing runs, author skills, and create custom tools.
- **Preset** — edit the active Chat Completion preset's parameters and prompt entries, compare against a reference preset, adapt a preset for orchestration or tool tasks, and extract reusable skills.
- **Character card** — edit the active character card's fields and bound world books.
- **World book** — edit globally active world books or the books bound to the current character and chat.
- **Image Generation** — edit illustration prompt presets, exploration prompts, archived character visual profiles, and ComfyUI API-format workflows with live node introspection, draft test generation, and sandboxed prompt simulation in **Simulation Review**.

Proposed changes appear in a **Change list** with before/after diffs. Tick the changes to apply, discard them, or enable **Apply automatically** to apply edits immediately while keeping every step undoable. You can also attach screenshots or reference images in the composer via **Attach images**, clipboard paste, or drag-and-drop; attached images stay in multi-turn context, copy into new branches with **Branch from here**, and are removed automatically when deleting or clearing conversations.

![Workbench AI iteration](/images/workbench/03-ai-iteration.png)

### Change history

At the top of the page, **Config snapshot backups** lets you save named server-backed configuration snapshots with **Save snapshot**, import sanitized JSON snapshots with **Import backup**, export any snapshot to JSON, or restore a snapshot in place with **Restore** while keeping local API keys, endpoint addresses, and connection profiles intact. Workbench also creates automatic pre-change safety snapshots before applying a scenario setup, applying a preset pack, applying Q&A modification proposals, or restoring another snapshot.

Below snapshots, **Change history** lists changes applied from **Quick Setup**, **Feature quick controls**, **Q&A** approval cards, **AI iteration**, or suggestion actions, filterable by target. Entries carry durable undo snapshots for Quick Setup, quick controls, and Q&A fixes so each item can be undone individually across page reloads while keeping newer independent edits intact. In **Easy** mode, the toolbar also provides **Restore recommended setup** to switch to **Long story memory** with all other helpers off while recording the change in history.

### Preset packs

Click **Preset packs** from **Quick Setup**, **Overview**, or **Settings** — or click **Preset pack** inside Memory Graph, Multi-Agent Orchestrator, Web Search, or Image Generation settings — to open the unified **Preset Packs** dialog:

- **Library** — browse saved server-backed packs filtered by scope, apply a pack with automatic pre-change backup and rollback protection, export it as `.json`, or delete it with two-step confirmation.
- **Import** — drag-and-drop, pick a `.json` file, or paste pack JSON to preview modules, bundled feature presets, and stripped-field notices before saving or clicking **Apply now**. Dropping a full bundle inside a single-module entry extracts only that module and its referenced presets; colliding bundled preset names are saved under distinct names and remapped automatically.
- **Export** — package a **Full bundle** or an individual module with metadata, tags, and referenced custom feature presets while automatically stripping API keys, backend URLs, local connection bindings, and executable custom tools.

![Workbench Change history](/images/workbench/04-change-history.png)

### Memory graph

Embeds the full Memory Lens workspace directly inside Workbench:

- **Graph** — interactive relationship web and chronological layout with node/relation filters and a detail inspector.
- **Timeline** — chronological story view grouped by summary tiers.
- **Data table** — tabular view with inline field editing.
- **Memory structure** — type and field editor, starter templates, import/export, persistent injection controls, and tag filtering.
- **Settings** — extraction cadence and built-in floor hiding presets, LLM or RAG recall, compression, token trace, and iteration AI selection.

### Unsaved changes indicators

When a workspace has unsaved edits—such as Memory Graph settings or structure, Orchestration flow drafts, or Character Archive edits—Workbench highlights the save bar inside the view, marks the sub-tab and left-rail workspace tab with an amber indicator, displays an unsaved state on the collapsed pill, and shows a non-blocking reminder with a quick jump-back button when switching tabs or collapsing the window.

### Orchestration

Embeds the full Orchestra Lens workspace directly inside Workbench:

- **Flow** — visual workflow graph across **Pipeline** (Spec), **Single assistant** (Single Agent), **Dispatch** (Agenda), **Research loop** (Loop), and **Director team** (Director) modes; select any agent to inspect or edit its role prompt, task template, model, and tools.
- **Run** — live and recent run trace with step timeline, tool arguments and results, final output, JSON trace export, and one-click AI diagnosis.
- **History** — past runs recorded in this browser.
- **Stats** — per-agent duration and error breakdown with one-click bottleneck diagnosis.
- **Setup** — preset library management, global vs. character scope switching, skill management, and custom tools.
- **Settings** — execution mode, shared runtime limits, injection position and depth, and iteration AI selection.
- **Notes** — open and closed plot threads for the current chat.

### Image Generation

Embeds the Image Generation workspace directly inside Workbench:

- **Image Studio** — conversational workspace for free image generation and source image editing, with visual review, session branching, gallery history, and single-image regeneration.
- **Character Archive** — global library of plain-text character descriptions and labeled reference images, with **AI Profile Builder** and **Refine with AI** conversational authoring alongside manual editing.
- **Run Traces** — live and recent illustration and exploration run traces with round timelines, prompts, JSON export, and one-click AI diagnosis.

### API & Presets

Manage your main chat connection, global background auxiliary model, saved connection profiles, and clean feature presets in real-time sync with Connection Manager.

- **Quick assignment** — set the **Main chat connection** or switch to **Unbound (use current manual connection)**, choose the **Global auxiliary model** or **Follow current main chat model**, and select the **Global auxiliary feature preset** across official built-in defaults, **Follow active main preset**, or any saved preset. Expand **Per-feature overrides** to assign models and presets individually for registered extension AI slots and **Workbench AI**.
- **Saved connections** — filter saved profiles across **All**, **Chat**, **Embedding**, and **Rerank**, jump to the full drawer with **Open Connection Manager** or **Edit in Connection Manager**, or remove a profile with **Delete** while clearing references in extension and Workbench slots. Click **Add connection** to create a **Chat**, **Embedding**, or **Rerank** profile inline, probe available models via **Fetch models** with **Cancel** support and **Filter models…** search, and—for chat connections—choose **Set as main chat**, **Set as global auxiliary**, or **Save without assigning** under **Assign after saving**.
- **Feature presets** — click **View** to open **Built-in plugin-only** or **Built-in agent-director** in the read-only viewer, click **Import to preset library** to save an editable copy, or click **Derive from an existing preset** to build a feature preset from an existing preset. Click **Upload local .json** to import a JSON preset file up to 2 MiB, or click **Import from link** to fetch a direct `.json` URL or GitHub file link; connection credentials are stripped automatically, and imported presets appear immediately in your preset library.

### Settings

Configure one shared **AI connection** and **Generation preset** for Q&A and every AI iteration target, or set a target individually.

![Workbench Settings](/images/workbench/05-settings.png)

- **Interface & entry** — choose **Interface mode** between **Easy** and **Expert**, and select **Quick entry style** between **Top bar icon**, **Bottom-right floating pill**, and **Wand menu and shortcut only** with immediate effect.
- **Global auxiliary model source** — displays the active background model and preset, with **Manage in API Settings** jumping directly to **API & Presets**.
- **Shared** — the connection profile and generation preset used by targets that follow shared settings. **Generation preset** defaults to **Default (Built-in plugin-only)**, with options for **Follow active main preset** or a user preset.
- **Set individually** — settings rows for Q&A and each AI iteration target. **Follow plugin setting** uses the iteration AI configured in the plugin, **Follow shared settings** uses the shared block, **Built-in · plugin-only** pins the read-only built-in preset directly, and **Follow active main preset** routes to the active main preset. The **Current source** column resolves each value through target, plugin, shared settings, and the built-in `plugin-only` preset.
- **Built-in preset actions** — **View built-in plugin-only** opens a read-only viewer displaying full sampling parameters and prompt entries, offering **Copy to my presets (editable)** to save a copy to your library and **Open as reference in Preset Workbench** to inspect it as a reference. **Derive from an existing preset** opens the preset workspace with **Jailbreak-only** and **Built-in · plugin-only** preselected.
- **Confirmation** — toggle whether AI iteration shows changes in a review list before applying.
- **Read** — choose which local sources Q&A may access, how many surrounding chat floors to include, whether to redact secrets, and whether to preview before sending.
- **Window** — choose **Workbench default size** (`Small window` / `Large window`), configure the shared **Run panel** auto-open toggle and **Run panel default size**, set the `Alt+W` shortcut, or reset both windows' desktop and mobile positions immediately.
- **Suggestions** — enable or disable individual local check rules.
- **Prompts** — inspect the system prompts used by Q&A and each AI iteration target, and toggle the workbench instruction prefix.

## Related pages

- [Memory Graph](/features/memory-graph) — long-term memory extraction, recall, and structure
- [Multi-Agent Orchestration](/features/orchestrator/) — workflow modes, presets, and skills
- [Completion Preset Assistant](/features/preset-assistant) — preset editing modes and skill extraction
- [Character Card Editor Assistant](/features/card-editor/) — character card editing and CardApp Studio
- [Image Generation & AI Illustration](/features/image-generation) — image backends, reference images, character archive, and Studio workflows
- [Workbench Extension API](/development/extension-api/workbench) — register custom workspaces, iteration targets, Q&A providers, and suggestion rules
