# Loop Mode

::: tip What Loop Mode Does
Loop (**Research loop** in Workbench) gives one agent a single continuous conversation with tools so it can query chat history, world books, Memory Graph, notes, and web search across multiple rounds before submitting a compact orchestration result for the main model.
:::

::: quick
## Step 1: Save a Function-Calling Connection Profile {#quick-prerequisites}

Loop relies on multi-round tool calls, so choose a chat-completion model that supports function calling:

1. Open **API Connections** in the top bar and confirm your API is connected.
2. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name such as `Research Loop Model`, and confirm. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) for details.

## Step 2: Switch to Research Loop Mode and Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and click **Orchestration** in the left rail.
2. Open the topbar mode selector and choose **Research loop**.
3. Turn on **Enable orchestration**.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Set Connection Profile, Preset, Tool Groups, and Stop Rule {#quick-setup}

1. Open **Orchestration → Settings**. Under **Default API and prompt preset**, select your saved **Connection profile** and leave **Generation preset** on **Default (Built-in plugin-only)**. Confirm **Loop max rounds** (default `40`) and **Loop wall-clock budget (seconds)** (default `300`).

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

2. Open **Orchestration → Setup**, check only the tool groups you want this turn to query—such as **Chat**, **World book**, and **Memory Graph**—and leave unused tool groups unchecked.
3. Click the Researcher agent in **Flow** (or **Setup**) and verify its **Role prompt** states an explicit stopping condition—for example:

```text
Gather only the chat turns, world book entries, and memory facts needed for the current beat. Once you have enough context, stop searching and call Submit result immediately.
```

4. Click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so Loop queries the same cleaned turns. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 5: Send a Message and Verify Tool Lookups {#quick-verify}

1. Return to the main chat and send a message.
2. Watch the floating **Run panel** display each tool call round and click any tool row to verify its arguments and returned snippets.
3. Confirm the Researcher calls **Submit result** before the main model replies.

![Expanded tool call round and returned data inside the Run panel](/images/run-panel/03-panel-tool-expanded.png)
:::

::: full
Loop (**Research loop** in Workbench) gives one agent a single growing conversation and lets it call tools until it submits a final orchestration result. It fits turns that require open-ended research before writing: reading recent turns, checking world books and Memory Graph, and distilling a concise brief for the main model.

```d2
direction: down

start: "A new turn arrives" {
  shape: oval
  style.fill: "#e8f5e9"
}

loop: "One agent on the job" {
  style.fill: "#e1f5ff"

  think: "Read what has been gathered\nand pick the next move" {
    style.fill: "#fffde7"
  }

  decide: "Ready to write the result?" {
    shape: diamond
  }

  tool: "Call a tool\nrecent chat · world book · memory ·\nnotes · web search\nthe result joins the same conversation" {
    style.fill: "#fff3e0"
  }

  finish: "Write the orchestration result" {
    style.fill: "#c8e6c9"
  }

  think -> decide
  decide -> tool: "not yet"
  decide -> finish: "enough context"
  tool -> think: "continue"
}

out: "Injected into the main prompt" {
  shape: oval
  style.fill: "#f3e5f5"
}

start -> loop.think
loop.finish -> out
```

## How it differs from Spec and Agenda

Spec and Agenda split work across stages or workers that switch presets between calls and exchange only structured handoffs.

Loop keeps one agent and one continuous conversation. Tool calls, results, and intermediate reasoning stay in context across rounds, prompt caching hits continuously, and each lookup adapts dynamically to the previous tool output.

Choose Spec mode for a predictable fixed pipeline, Agenda mode for planner-driven worker dispatch, and Loop mode when one agent should research autonomously and return a single conclusion.

## Getting started

1. In **Workbench → Orchestration**, select **Research loop** from the mode picker.
2. Under **Orchestration → Settings** or **Flow**, choose a saved **Connection profile** from [API Connections](/core/connections#saving-connection-profiles) and keep **Default (Built-in plugin-only)** for the generation preset.
3. In **Flow** or **Setup**, edit the Researcher agent's **Role prompt** to state its task and stopping condition.
4. Enable the tool groups needed for this workflow under **Setup**.
5. Chat normally and follow the agent's lookups and final brief in the **Run panel** dock or **Orchestration → Run**.

Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently (leave **Plugin Requests** unchecked on those rules); when a cleanup rule checks **Alter Outgoing Prompt** to keep saved chat intact, also check **Plugin Requests** alongside the target message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope).

## Editor

- **Role prompt** in **Flow** or **Setup**: defines the agent's role, research task, and explicit stopping condition.
- **Loop max rounds** in **Settings**: defaults to `40`; one round counts one model request plus its tool results.
- **Loop wall-clock budget (seconds)** in **Settings**: defaults to `300` seconds; expiration ends the loop.
- **Tool toggles** in **Setup**: grouped by purpose; only checked groups appear in the agent's tool list.
- **AI model** in **Flow**: overrides the global default so Loop can run on a faster or lower-cost saved connection profile.

## Available tools

Tools are organized by functional group and exposed to the agent when enabled:

- **Chat**: read a floor range and search all floors with regular expressions.
- **World book**: search enabled entries, read full entry bodies, or force an inactive entry into the main model's context for the current turn.
- **Memory Graph**: inspect candidate nodes, search by keyword or vector meaning, look up entities by name, create, edit, and delete nodes and links, inspect schema types, and compact event tiers.
- **Notes**: open and close plot threads to track foreshadowing and character promises across turns.
- **Web search**: query the search extension and fetch result page text.
- **Submit result**: write the final orchestration result and finish the run (always enabled).

Available tool groups reflect currently installed and enabled extensions.

## Safeguards

Execution ends automatically when any of these conditions occur:

- You click **Stop run**, or generation is cancelled upstream.
- The wall-clock budget expires.
- The maximum round count is reached.
- The agent completes several consecutive rounds without calling a tool.

When a safeguard triggers, Loop forwards the agent's latest natural-language text as the orchestration result.

## Common questions

### The agent keeps looping without stopping

Add an explicit stopping condition to the role prompt, such as "once the current scene has what it needs, call Submit result immediately." Disabling unnecessary tool groups also curbs excess lookups.

### A tool is missing

Verify that the tool group is checked under **Setup** and that the corresponding extension is enabled. Web search also requires a configured provider in [Web Search](/extensions/search-tools).

### The run is slow or expensive

Assign a faster saved connection profile in **Flow**, enable only essential tool groups, and lower **Loop max rounds**. Memory Graph semantic search requires an embedding profile configured under **Connection Profile → Embedding** in [API Connections](/core/connections#saving-connection-profiles).

### The result is missing from the main prompt

Verify that **Enable orchestration** is on and **Research loop** is selected, then inspect the **Run panel** dock or **Workbench → Orchestration → Run** to confirm the run completed. Cancelled or failed runs skip injection.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save chat and embedding connection profiles
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration overview](/advanced/orchestrator/) — mode selection and shared settings
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — edit Loop configuration in natural language
- [Custom tools](/advanced/orchestrator/custom-tools) — extend Loop with custom capabilities
- [Notes](/advanced/orchestrator/notes) — saving and tracking plot threads
- [Memory Graph](/advanced/memory-graph) — long-term memory Loop can query
:::
