# Memory Graph

::: tip What Memory Graph Does
Memory Graph extracts important facts from long conversations into structured memory nodes in the background and injects relevant entries into the prompt, maintaining continuity across hundreds of turns.
:::

::: quick
## Step 1: Confirm a Saved Connection Profile {#quick-prerequisites}

Memory Graph picks models exclusively from saved **Connection Profiles**:

1. Open **API Connections** in the top bar and confirm your main chat API is connected.
2. Scroll to **Connection Profile → Chat** and click **Create a new connection profile**.
3. Enter a clear name such as `Main Chat` or `Fast Helper` and click confirm. For full profile options, see [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles).

## Step 2: Enable Memory Graph (Pick One Path) {#quick-setup}

### Path A: One-Click Quick Setup (Recommended for Beginners) {#quick-path-a}

1. Press `Alt+W` (or open the wand menu next to the chat input and click **Workbench**).
2. In **Easy** mode, stay on the **Quick Setup** tab.
3. Click the **Long story memory** scenario card (or **Memory + status-bar strip** if your replies contain status bars or thinking blocks).
4. Click **Confirm** to apply **Balanced** extraction cadence automatically.

### Path B: Manual Setup in Memory Graph Settings {#quick-path-b}

1. Open **Workbench** (`Alt+W`, wand menu → **Workbench**, or **Extensions → Memory → Open in Workbench**) and click **Memory graph** in the left rail.
2. Click the **Settings** tab at the top of the **Memory graph** workspace.
3. Turn on **Enable Memory Graph**.
4. Under extraction and recall model settings, open each **Connection profile** dropdown and select your saved profile (or keep **Follow Background Helper API** if you configured a global auxiliary model).

   ![Selecting a saved connection profile inside a plugin dropdown](/images/connections/02-plugin-select-profile.png)

5. Leave each chat-completion preset dropdown on **Default (Built-in plugin-only)** so structured extraction stays clean. Switch to **Follow active main preset** or click **Derive from an existing preset** only when the selected model requires custom prompt rules.
6. Under **Extraction Cadence & Floor Hiding**, keep **Balanced · Recommended** selected, then click **Save**.

## Step 3: Sync Status-Bar or Thinking-Tag Regex Cleanup (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so Memory Graph reads the same cleaned text. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit button on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects** (plus **User Input** if it cleans user text), keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. For the full scope matrix, see [Regex Rule Scope](/extensions/regex/scope).

## Step 4: Verify Extracted Memory Nodes {#quick-verify}

1. Return to the main chat and exchange two full turns (under **Balanced · Recommended**, extraction runs every 2 AI replies).
2. Open **Workbench → Memory graph → Graph** (or **Data table**).
3. Confirm that character, location, and event nodes from those turns appear in the graph.

![Memory Graph view populated with extracted nodes](/images/memory-graph/memory-graph-view.png)

4. To customize memory types, add fields, merge duplicate nodes, or adjust tag filtering in natural language with line-level diff preview and Undo, open [AI Assistant](/advanced/workbench/ai-assistant) inside Workbench.
:::

::: full
## How it works

Memory Graph runs three background tasks across the conversation lifecycle:

```d2
direction: down

CHAT: "Chat Turns" {
  style.fill: "#e1f5ff"
  style.stroke: "#0277bd"
  style.bold: true
  style.font-size: 20
}

CLEAN: "Regex \"Plugin Requests\" & Tag Filter" {
  style.fill: "#fff3e0"
  style.stroke: "#ef6c00"
  style.bold: true
  style.font-size: 20
}

EXTRACT: "Memory Extraction" {
  style.fill: "#e0f2f1"
  style.stroke: "#00695c"
  style.bold: true
  style.font-size: 20
}

STORE: "Graph Storage" {
  style.fill: "#f3e5f5"
  style.stroke: "#6a1b9a"
  style.bold: true
  style.font-size: 20
}

INJECT: "Recall Injection → Main Prompt" {
  style.fill: "#e8f5e9"
  style.stroke: "#2e7d32"
  style.bold: true
  style.font-size: 20
}

CHAT -> CLEAN: "AI replies & user turns" { style.font-size: 16 }
CLEAN -> EXTRACT: "After AI reply" { style.font-size: 16 }
EXTRACT -> STORE: "Nodes & summaries" { style.font-size: 16 }
STORE -> INJECT: "Relevant & always-visible" { style.font-size: 16 }
CLEAN -> INJECT: "Current scene" {
  style.stroke-dash: 3
  style.font-size: 16
}
```

- **Extraction**: After an AI reply, Memory Graph reads the cleaned turn and records lasting facts as typed nodes. Four default types cover standard roleplay: characters (identity, relationships, goals, inventory), locations (controller, danger, status), events, and plot threads. Types and record items can be customized globally or per character card.
- **Recall**: Before generating the next reply, Memory Graph selects nodes relevant to the current scene and injects them into the prompt alongside persistently injected nodes. By default an LLM judges relevance; RAG vector recall is also supported.
- **Compression**: As events accumulate, older events merge automatically into higher-tier summaries while underlying details stay expandable and recallable in the graph.

Extraction can run built in or be delegated to the memory curator agent in [Multi-Agent Orchestration](/advanced/orchestrator/).

## Getting started

1. Open **Workbench** (`Alt+W`, wand menu → **Workbench**, **Top bar icon**, or **Extensions → Memory → Open in Workbench**) and switch to the **Memory graph** workspace tab.
2. Open **Memory graph → Settings** and enable **Enable Memory Graph**.
3. Choose the **Connection profile** and chat-completion preset used for extraction and recall. Each preset dropdown defaults to **Default (Built-in plugin-only)**, or picks **Follow active main preset** or a user preset. Click **View built-in plugin-only** to inspect parameters and entries in read-only mode or copy an editable version, or click **Derive from an existing preset** to open **Workbench → AI Assistant** with a derivation prompt referencing **Built-in · plugin-only**. A smaller, fast model works well for structured extraction.
4. Chat normally, then open **Memory graph** in Workbench to inspect the generated graph.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save at least one profile in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) before picking an extraction or recall model in Memory Graph. Leaving the slot on **Follow Background Helper API** inherits the global auxiliary model configured under **Connection Profile → Background auxiliary**.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for reliable structured tool calling; switch to **Follow active main preset** or derive a custom preset only when the chosen model needs specific prompt instructions.
- **Regex Scope & Tag Filter**: Before extraction and recall read chat messages, Luker runs matching regex rules configured with **Plugin Requests** followed by Memory Graph's built-in **Tag filter**. Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so Memory Graph reads cleaned text automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the target message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so extraction and recall receive the same cleaned text.

## Views in Workbench

The **Memory graph** workspace inside Workbench provides five views:

- **Graph** — interactive Relationship web and Chronological layouts with node/relation filters, injected-text inspection, and a node details panel.
- **Timeline** — chronological story view grouped by summary tiers.
- **Data table** — tabular view of nodes with inline field editing.
- **Memory structure** — edit memory types, record items, extraction rules, persistent injection toggles, templates, import/export, and the **Tag filter** for stripping thinking blocks or status bars before extraction and recall read AI replies.
- **Settings** — extraction cadence and built-in floor hiding presets with live animated preview, LLM or RAG vector recall, compression thresholds, and token usage trace.

### Extraction cadence and floor hiding

Under **Memory graph → Settings**, extraction frequency and old-floor hiding are configured together under **Extraction Cadence & Floor Hiding**. By default, Memory Graph uses **Balanced · Recommended**: it extracts every 2 AI replies in one batch and hides chat messages older than the latest 5 floors from the generation model so older history is supplied by the memory graph while the latest 2 turns plus the newest user message remain verbatim.

Pick another preset card to trade between update frequency and raw context length, choose **No floor hiding** to keep full raw chat history visible, or click **Custom…** to enter exact numbers and extraction mode in a modal with a live timeline preview and gap warning.

![Memory Graph view in Workbench](/images/memory-graph/memory-graph-view.png)

![Memory Timeline view](/images/memory-graph/memory-timeline-view.png)

![Memory Data table view](/images/memory-graph/memory-table-view.png)

## Reviewing and editing with AI

In **Data table** or **Graph**, edit fields, titles, and links directly; changes save to the current chat.

For broader edits, switch to **Workbench → AI Assistant** to:

- Update **Memory Graph configuration** — describe new memory types, record items, extraction instructions, or injection/compression adjustments globally or for the active character.
- Repair **Memory Graph content** — describe repairs in plain language, such as merging duplicate character nodes, updating outdated location states, or adding missing relationships in the current chat.

Every change renders an inline unified diff card with an **Undo** button beneath the reply, and stays undoable across reloads in **Change history**.

![Repairing Memory Graph nodes with AI](/images/memory-graph/memory-ai-revise-proposal.png)

## Fitting the structure to your world

Under **Memory graph → Memory structure**, or via **Workbench → AI Assistant**, add types and record items tailored to your setting—such as magic systems, factions, or investigation clues—or start from a built-in template.

![Memory structure editor](/images/memory-graph/memory-schema-editor.png)

Custom structures save globally or per active character card (travelling with the card on export). Each type carries its own extraction instructions and optional extraction cadence.

### Persistent injection

World laws, inviolable character traits, and core plot threads belong in the prompt every turn. Enable **Always visible to the AI** on those memory types so their nodes are injected persistently. Setting a lookback floor limit moves older entries back into the on-demand recall candidate pool.

## Common questions

### Memories are wrong or duplicated

Describe the issue in **Workbench → AI Assistant** to merge duplicate nodes, fix fields, or update links in the current chat.

### What happens when I edit or delete a message

Memory Graph follows the chat history. Editing or deleting a message, or switching a swipe, rolls memory back to the state before the affected message.

### Moving to another device or sharing memories

Export graph JSON from **Memory graph → Settings** and import it into the target chat. Import supports keeping original floor numbers, binding nodes to the latest floor, or binding to a chosen floor.

### Regenerating on the same floor

Swipes and regenerations on the same floor reuse the previous recall result, keeping context consistent and skipping duplicate model calls.

## RAG vector recall

RAG recall uses vector search. Create an embedding profile under **Connection Profile → Embedding** in [API Connections](/core/connections#saving-connection-profiles), select an embedding model and connection, then select that profile in **Memory graph → Settings** and build the vector index before switching recall to RAG.

During recall, candidates are bucketed by node type according to **Default per-type quota**, and **Min similarity threshold** filters out vector hits below the configured score when set above `0`. You can also turn on **Enable rerank** and select a rerank profile to re-score each bucket before applying its quota. Rerankers may rank context-relevant roleplay memories lower, so compare recall with rerank off and on before keeping it enabled.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save chat and embedding connection profiles for Memory Graph
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Workbench](/advanced/workbench/) — unified workspace, AI Assistant, and Change history
- [Multi-Agent Orchestration](/advanced/orchestrator/) — hand memory curation to an orchestration agent
- [World Info basics](/core/world-info/) — how generated memories coexist with hand-written entries
- [Character card basics](/core/characters/cards) — custom memory structures travel with the card
:::
