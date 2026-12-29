# AI Assistant

::: tip What AI Assistant Does
**AI Assistant** is Luker's built-in diagnostic and authoring agent inside [Workbench](/advanced/workbench/)—inspecting live requests, logs, prompt dry-runs, and open UI state, and editing character cards, world books, presets, regex scripts, Memory Graph, Orchestration flows, and Skills in natural language with line-level diffs and cross-reload Undo.
:::

::: quick
## Step 1: Open AI Assistant Directly from Any Panel {#quick-open}

Choose the entry matching what you are working on:

- **Inside Workbench**: press `Alt+W` (or click **Workbench** in the top bar / wand menu) and select the **AI Assistant** tab.
- **Focused on a specific panel**: click the **AI** button on the **Character Card Editor** toolbar, **World Info** panel toolbar, or **Presets** drawer toolbar to open **AI Assistant** focused directly on that asset.
- **From a slow or failing orchestration run**: click **Not happy with the result? AI diagnosis** in the floating **Run panel** to open **AI Assistant** with the full run trace attached.
- **From a local health suggestion**: click **Have the AI look** on any card in **Workbench → Overview** to prefill diagnostic context.

## Step 2: Configure Connection Profile and Built-in Preset {#quick-ai-setup}

1. Confirm at least one chat connection profile is saved under **API Connections → Connection Profile → Chat** (see [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles)), or click **Workbench → API & Presets → Add connection** to save one inline.
2. Open **Workbench → Settings** and scroll to **AI used inside Workbench**.
3. Under **Shared**, pick your saved **Connection profile** and leave **Generation preset** on **Default (Built-in plugin-only)** so tool calling stays clean (or expand **Set individually** to assign a dedicated model to **AI Assistant**). Switch to **Follow active main preset** or click **Derive from an existing preset** only when specific prompt rules are required.
4. Click **Test default** and confirm the connection succeeds.

![Workbench Settings showing Shared connection profile, Default Built-in plugin-only preset, and individual overrides](/images/workbench/05-settings.png)

## Step 3: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so **AI Assistant** and embedded plugins read the same cleaned chat text. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 4: Send a Diagnostic or Editing Request {#quick-prompt}

1. In **Workbench → AI Assistant**, check the **Workspace context** column on the left listing live assets **AI Assistant** can inspect on demand: recent requests, frontend and server logs, active chat floors, character card, world books, active preset, variables, regex scripts, and Memory Graph nodes.
2. Click a starter chip above the input box or paste a concrete request matching the screenshot below:

```text
Inspect my latest Eldoria prompt breakdown and configure Memory Graph's tag filter to strip both thinking blocks and status-bar tags before extraction.
```

3. **AI Assistant** reads the latest prompt breakdown, applies the Memory Graph tag-filter update live, and renders an expandable line-by-line unified diff card with an **Undo** button beneath the reply.

![AI Assistant inspecting a prompt breakdown and updating Memory Graph tag filtering with an inline diff card and Undo button](/images/workbench/02-ai-assistant.png)

## Step 5: Review the Diff and Undo Anytime {#quick-undo}

1. Expand the diff card beneath the reply to inspect exact changed lines—open editors and extension settings refresh immediately without reloading the page.
2. Click **Undo** directly beneath the reply, or open **Workbench → Change history** later across page reloads to revert that turn's edits while keeping newer independent changes intact.

![Workbench Change history showing snapshot backups and individual Undo controls](/images/workbench/04-change-history.png)
:::

::: full
Available in both **Easy** and **Expert** modes inside [Workbench](/advanced/workbench/), **AI Assistant** combines live runtime diagnosis, browser inspection, and structured editing across Luker assets inside a single conversation, displaying a line-level unified diff card and non-destructive **Undo** whenever it writes persistent changes.

![Workbench AI Assistant inspecting prompt tokens and applying a Memory Graph tag-filter update with an inline diff card](/images/workbench/02-ai-assistant.png)

The **Workspace context** sidebar summarizes live assets **AI Assistant** can read on demand—recent requests, frontend and server logs, active chat floors, character card, world books, active preset, variables, regex scripts, connection profile, and installed extensions—and the composer provides one-click diagnostic starter chips.

## Direct Entry Points

- **Workbench tab**: press `Alt+W` (or open **Workbench** from the top bar or wand menu) and select **AI Assistant**.
- **Panel-toolbar AI buttons**: click the **AI** button on the **Character Card Editor** toolbar, **World Info** panel toolbar, or **Presets** drawer toolbar to open **AI Assistant** focused directly on that card, world book, or preset, with a **Back** button returning to that drawer.
- **Orchestrator Run Panel**: click **Not happy with the result? AI diagnosis** in the floating **Run panel** dock to open **AI Assistant** with the run trace ready for inspection.
- **Overview suggestions**: click **Have the AI look** on any local suggestion card in **Workbench → Overview** to launch **AI Assistant** with diagnostic metrics prefilled.
- **Card replacement world book merge**: after replacing an updated character card, click **Merge in AI Assistant** to compare old and new bound world books line by line and migrate your custom edits cleanly.

## Diagnosis & Live Page Inspection

- **Recent requests & prompt token breakdowns** — reads recent raw LLM request payloads, response metadata, and exact prompt token distribution to pinpoint what consumed context or why a model responded unexpectedly.
- **World Info activation & miss tracing** — explains why specific lorebook entries triggered, missed their keyword scan, or exceeded the token budget.
- **Frontend & server log inspection** — searches browser console logs, Luker built-in documentation, and core or installed extension scripts to trace errors to their root cause; in single-user mode or for administrator accounts under multi-user mode, also inspects backend server logs, server performance diagnostics, server runtime sources, and server configuration.
- **Prompt dry-run simulation** — runs a live dry-run prompt assembly and World Info activation scan against the active chat without calling the upstream LLM, writing the full assembled payload to session scratch space for exact verification.
- **Isolated regex testing & repair** — evaluates existing regex scripts and draft patterns inside a background worker thread against sample text or specific chat floors with macro preprocessing applied, fixing broken or slow expressions before saving.
- **Live browser page inspection & operation** — reads open dialogs, visible controls, and live UI state on the active page, operates controls with visible on-screen feedback, and captures viewport or element screenshots when the active model supports image input.

## All-in-One Data & Configuration Authoring

- **Character cards & alternate greetings** — creates and batch-edits character card fields, alternate greetings, character-bound presets, scoped regex scripts, and bound or global world books while keeping CardApp narrative content inside bound world books.
- **World Info bulk editing & post-replace merge** — searches, reorganizes, and batch-updates lorebook entries, researches canon online via the built-in web search tool, and merges customized entries cleanly when clicking **Merge in AI Assistant** after replacing an updated character card.
- **Chat completion presets & derivation** — edits sampling parameters, reasoning settings, prompt entries, and prompt ordering across global and character-bound presets; compares presets side by side; adapts full roleplay presets into clean `plugin-only` or `-orchestrator` presets; and extracts long writing rules into on-demand Skills.
- **Memory Graph nodes & schemas** — customizes memory types, record items, extraction cadence, persistent injection, and tag filters globally or per character, and directly repairs, merges, or deduplicates nodes and relationships in the active chat.
- **Multi-Agent Orchestration** — edits Spec, Single Agent, Agenda, Loop, and Director flows, agent prompts, model bindings, Skill visibility, and custom JavaScript tools, and diagnoses slow or failing run traces from the Run Panel.
- **Skills & Image Generation** — drafts and installs `SKILL.md` packs across any scope, and tunes illustration presets, exploration prompts, ComfyUI workflows, and Character Archive profiles.
- **Persistent states** — inspects and updates global state, character state, chat state, per-floor state, and preset state across built-in and third-party extension namespaces.

## Copyable Prompt Recipes

Paste and adapt any of these prompts directly inside **Workbench → AI Assistant**:

- **Inspect prompt budget and configure Memory Graph tag filtering** (shown in the screenshot above):

```text
Inspect my latest Eldoria prompt breakdown and configure Memory Graph's tag filter to strip both thinking blocks and status-bar tags before extraction.
```

- **Diagnose a missed World Info entry without calling the main model**:

```text
Run a dry-run prompt assembly on the active chat and tell me why the "Sunken Watchtower" world book entry did not activate on the latest turn.
```

- **Test and fix a broken or slow status-bar regex**:

```text
Test my status-bar regex against floor 5 in the isolated regex worker, fix why it misses multi-line blocks, and keep Alter Outgoing Prompt plus Plugin Requests checked.
```

- **Derive an orchestrator preset from your active roleplay preset**:

```text
Derive an -orchestrator copy of my current preset that keeps prose style and anti-cliché rules while disabling duplicated character card and world book placeholders.
```

- **Deduplicate and repair Memory Graph nodes in the active chat**:

```text
Inspect the current chat's Memory Graph nodes, merge any duplicate character entries for Seraphina, and update her current location to Silver Birch Glade.
```

- **Create and bind a writing-discipline Skill**:

```text
Create a global Skill named concise-dialogue that bans end-of-turn thematic summaries and bind it to the voice reviewer in Director mode.
```

- **Merge custom world book edits after updating a character card**:

```text
Compare the previous and updated bound world books for Seraphina, keep all new canonical entries, and migrate my custom Silver Birch Glade and faction-reputation edits without overwriting canon updates.
```

## Safety Net, Live Refresh, Compaction & Extensibility

- **Immediate live refresh** — saved changes update the open character card, world book editor, preset manager, chat state, Memory Graph, and extension settings live.
- **Line-level unified diff cards & three-way Undo** — every turn that writes persistent changes renders a collapsible line-by-line unified diff card and an **Undo** button beneath the reply. Undo reverts only that turn's edits across page reloads and separate sessions while keeping newer independent edits intact, and reports exact conflicting lines if the same line changed afterward.

![Workbench Change history showing snapshot backups and per-change Undo buttons](/images/workbench/04-change-history.png)

- **Image attachments & conversation branching** — attach screenshots or reference images via **Attach images**, clipboard paste, or drag-and-drop; edit an earlier message into a new branch or click **Branch from here** under any reply.
- **Context budget & compaction** — the header displays a live context-usage ring and a **Compact context now** button. When conversation context approaches the model's window, **AI Assistant** compacts older tool exchanges into a checkpoint summary with an expandable divider while keeping the full transcript readable.
- **Custom prompts, skills & tools** — inspect the active assembled prompt under **Workbench → Settings → Prompts**, optionally provide a **Custom system prompt override**, choose loaded skills under **Settings → Skills** (`*` loads Workbench-scoped skills and `manifest.json`-declared skills from enabled extensions automatically; click **Manage skills...** to open the unified Skill Manager), and add custom JavaScript tools under **Settings → Custom tools** alongside the preloaded **Web Search & Page Reader** tool.

## Linkage with Connection Profiles, Presets, and Regex

![Workbench Settings showing Shared connection profile, Default Built-in plugin-only preset, and individual overrides](/images/workbench/05-settings.png)

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) or via **Workbench → API & Presets → Add connection** before selecting them under **Settings → AI used inside Workbench** (either in **Shared** or as a dedicated override under **Set individually**).
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for **AI Assistant** so tool calling stays clean and predictable; switch to **Follow active main preset** or click **Derive from an existing preset** only when specific model or prompt rules are required.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so plugins read cleaned history automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the relevant message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so plugin requests receive the same cleaned text.

## Related pages

- [Workbench Overview & Setup](/advanced/workbench/) — interface modes, Quick Setup, Overview, Change history, Preset packs, and embedded extension workspaces
- [CLI & MCP Server](/advanced/workbench/cli-and-mcp) — drive the same server virtual filesystem, Page Bridge, and TurnLedger undo from external coding harnesses and MCP clients
- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for Workbench and background plugins
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Memory Graph](/advanced/memory-graph) — long-term memory extraction, recall, and structure
- [Multi-Agent Orchestration](/advanced/orchestrator/) — workflow modes, presets, and skills
- [Skills](/advanced/skills/) — authoring and managing reusable skills across global, workbench, preset, orchestration, and character scopes
- [Workbench Extension API](/development/extension-api/workbench) — register custom agent tools, workspaces, Overview providers, and suggestion rules
:::
