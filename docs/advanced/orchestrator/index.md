# Multi-Agent Orchestration

::: tip What Multi-Agent Orchestration Does
Before a reply is generated, the Orchestrator runs a team of agents to collect scene state, world rules, and plot guidance, injecting a compact orchestration result into the main prompt or having a Director writing team draft and submit the reply directly.
:::

::: quick
## Step 1: Save an API Connection Profile {#quick-prerequisites}

Orchestrator agents only read models from saved **Connection Profiles**:

1. Open **API Connections** in the top bar and verify your main chat API responds normally.
2. Scroll to **Connection Profile → Chat** and click **Create a new connection profile**.
3. Give the profile a name such as `Main Chat` or `Fast Agent` and confirm. For full profile setup, see [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles).

## Step 2: Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open the wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**).
2. Click **Orchestration** in the left rail of Workbench.
3. Turn on **Enable orchestration**. The bundled **Pipeline** (Spec) workflow is ready to run immediately.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Assign Connection Profile and Built-in Preset {#quick-model}

1. Inside **Workbench → Orchestration**, click the **Settings** tab.
2. Under **Default API and prompt preset**, open **Connection profile** and pick a saved profile.

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

3. Leave **Generation preset** on **Default (Built-in plugin-only)** for **Pipeline**, **Single assistant**, **Dispatch**, and **Research loop**, or **Default (Built-in agent-director)** if you switch the topbar mode selector to **Director team**. Switch to **Follow active main preset** or click **Derive from an existing preset** only when custom prompt rules are needed.
4. Click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so every orchestrator agent reads the same cleaned history. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit button on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. To also strip custom thinking tags or formatting noise from sub-agent responses before they reach downstream stages or the main agent, create a rule checking **Plugin Replies**; see [Regex Rule Scope](/extensions/regex/scope).

## Step 5: Send a Message and Inspect the Run Panel {#quick-verify}

1. Return to the main chat and send a normal message.
2. Watch the floating **Run panel** open automatically and stream each agent's round live.

![Floating Run panel opening as orchestration runs](/images/run-panel/01-panel-initial.png)

3. Click any agent row or tool call inside the **Run panel** to expand its arguments and returned results; once the run finishes, the main reply appears in chat.

![Expanded tool call showing arguments and returned results in Run panel](/images/run-panel/03-panel-tool-expanded.png)

4. To customize workflow agents, tune prompts, or diagnose a slow or unexpected run in natural language with line-level diff preview and Undo, open [AI Assistant](/advanced/workbench/ai-assistant) or click **Not happy with the result? AI diagnosis** inside the **Run panel**.
:::

::: full
A single generation must juggle character consistency, scene continuity, world rules, plot progression, and prose at once. The Orchestrator runs a team of agents ahead of the main model to extract important state from recent turns, identify active world rules, plan what the turn should accomplish, and review the plan. Most modes inject a compact orchestration result into the main prompt; Director mode has its lead writer draft and submit the reply directly.

**The orchestrator ships with a working default Spec workflow; enable it and it runs.** Inspect and customize every execution mode inside **Workbench → Orchestration** or through **Workbench → AI Assistant**.

::: info When it runs
The Orchestrator triggers on ordinary replies, continue, regenerate, swipe, and impersonate, after World Info parsing and before the main reply. Live run traces appear in the **Run panel** and browser run history.
:::

## Walkthrough Using the Default Workflow

### Step 0 — Prerequisites {#step-0}

- The main chat generates replies through a chat-completion connection.
- Save at least one API connection profile in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles).
- The current chat has several turns of dialogue.

### Step 1 — Enable Orchestrator {#step-1}

Open **Workbench** (`Alt+W`, wand menu → **Workbench**, **Top bar icon**, or **Extensions → Orchestrator → Open in Workbench**), switch to the **Orchestration** workspace tab, and turn on **Enable orchestration**.

![Orchestrator enable toggle](/images/orchestrator/orch-toggle.png)

### Step 2 — Pick a Model and Preset for the Agents {#step-2}

In **Orchestration → Settings**, choose the **Connection profile** and **Generation preset** under **Default API and prompt preset**. **Generation preset** defaults to **Default (Built-in plugin-only)** in Spec, Single Agent, Agenda, and Loop modes, and **Default (Built-in agent-director)** in Director mode; **Follow active main preset** uses the active main preset. Click **View built-in plugin-only** or **View built-in agent-director** to inspect or copy the built-in preset, or click **Derive from an existing preset** to open **Workbench → AI Assistant** with a preset derivation prompt tailored to the active execution mode. Assign a connection and preset per agent inside **Flow** to override the global default.

::: tip Cost control
Every node in the orchestrator makes a model call. Assign a faster, lower-cost connection profile globally when the main chat uses a high-cost model, and override individual agents inside **Flow** where higher quality matters.
:::

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) before picking them in **Orchestration → Settings** or per-agent overrides in **Flow**. Leaving the slot empty inherits the global background auxiliary model.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for non-takeover modes and **Default (Built-in agent-director)** for Director mode so tool calls stay clean; switch to **Follow active main preset** or click **Derive from an existing preset** only when specific prompt rules are required.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so orchestrator agents read cleaned text automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the target message type such as **AI Output** so orchestrator agents receive the same cleaned history. To strip custom thinking tags or formatting noise returned by sub-agents before handoff to downstream stages or the lead writer, check **Plugin Replies** in [Regex Rule Scope](/extensions/regex/scope).

### Step 3 — Send a Message {#step-3}

Send a message in the chat with the remaining settings at their defaults. Before the main model replies, the default Spec workflow executes in the background.

### Step 4 — Review the Run {#step-4}

As soon as a run starts, the floating **Run panel** dock opens automatically in your chosen default window size (`Small window` or `Large window`). It updates live as rounds progress; expand any agent row to inspect model thinking, tool calls, and results.

![The Run Panel as a director run begins](/images/run-panel/01-panel-initial.png)

As the model streams output, the panel updates in place:

![Streaming progress: reasoning, text, and tool sections fill in real time](/images/run-panel/02-panel-streaming.png)

Expand any tool call to inspect its inputs and outputs:

![A tool call expanded — arguments and results](/images/run-panel/03-panel-tool-expanded.png)

On narrow mobile screens (`<= 640px`), the dock stays a compact rounded floating window above the input bar—drag the header to reposition it, double-tap the header or tap Enlarge/Shrink to switch between small and large views, or collapse it into a draggable corner pill:

![Run Panel floating on a phone-sized viewport](/images/run-panel/05-panel-mobile.png)

From the **Run panel** dock you can:

- **Stop run** while execution is in progress
- **Inspect run** to jump into **Workbench → Orchestration → Run** for the full timeline and segment view
- **Export trace** to download the full run as JSON
- **Not happy with the result? AI diagnosis** to jump into **Workbench → AI Assistant** with the run context pre-filled

Configure **Open automatically on run** and **Run panel default size** (`Small window` / `Large window`) in the Run panel menu, Orchestrator settings, or Workbench settings, or reopen the dock anytime from the wand menu → **Run panel**.

Choose an execution mode based on your workflow:

- A fixed, repeatable flow → [Spec mode](/advanced/orchestrator/spec)
- One call that injects focused guidance → [Single Agent mode](/advanced/orchestrator/single)
- Dynamically choosing which agents run from intermediate results → [Agenda mode](/advanced/orchestrator/agenda)
- One agent calling tools until it decides to stop → [Loop mode](/advanced/orchestrator/loop)
- A multi-agent writing team drafting and submitting the reply directly → [Director mode](/advanced/orchestrator/director)

::: tip Customization entry point
**[Workbench AI Assistant](/advanced/workbench/ai-assistant)** supports every execution mode: describe the goal in plain language, inspect the inline diff card, and undo any turn at any time.
:::

## Execution Modes

| Mode | Workbench label | Structure | Best for | Skills | Detailed docs |
|---|---|---|---|---|---|
| **Spec** (default) | **Pipeline** | Fixed sequence of stages and nodes | Predictable, repeatable workflows | Choose visible skills per node | [Spec mode](/advanced/orchestrator/spec) |
| **Single Agent** | **Single assistant** | One standalone agent node | Low cost and low latency | Choose skills on that node | [Single Agent mode](/advanced/orchestrator/single) |
| **Agenda** | **Dispatch** | Dispatcher agent selects workers dynamically | Variable flows determined per turn | Choose separately for dispatcher and workers | [Agenda mode](/advanced/orchestrator/agenda) |
| **Loop** | **Research loop** | Single agent calls tools across rounds until done | Exploratory research and dynamic decisions | Choose skills on the Loop agent | [Loop mode](/advanced/orchestrator/loop) |
| **Director** | **Director team** | Lead writer with sub-agent team writes the reply | High-quality long-form roleplay | Choose separately for lead writer and sub-agents; default skills bundled | [Director mode](/advanced/orchestrator/director) |

Switch modes from the mode selector in the **Orchestration** workspace topbar. Under **Setup**, Spec and Agenda can copy agents between modes.

::: info Skills
Every mode can restrict which skills each agent sees. Director ships with default skills bound; agents in other modes see every installed skill by default. See [Orchestrator integration](/advanced/skills/orchestrator-integration) for details.
:::

## Common Configuration

These settings live in **Workbench → Orchestration → Settings** and apply across modes.

### Result Injection

The orchestrator's final output is injected into the prompt sent to the main model (in Director mode, the lead writer submits the message body directly).

| Setting | Default | Description |
|---|---|---|
| Injection position | `At Chat Depth` | Where in the prompt to insert the result |
| Injection depth | `0` | Depth at the chosen position |
| Injection role | `System` | One of `System` / `User` / `Assistant` |
| Custom instruction | One default sentence | Prepended to the result text |

The result binds to the user-message floor that triggered orchestration. Swiping on the same floor reuses the existing result; changing configuration reapplies the latest result.

### Character Card Binding

Save orchestration profiles on a character card under **Orchestration → Setup** (or write to character scope via **Workbench → AI Assistant**):

- The profile exports with the card so recipients receive the recommended workflow.
- Switching to the card applies its profile automatically.
- **Mode pinned to this card** locks the card's execution mode (`Pipeline`, `Dispatch`, `Research loop`, or `Director team`).
- **Clear presets from this card** reverts to the global profile.

### Import / Export

Import and export Spec, Agenda, Loop, and Director profiles as JSON from the preset bar under **Orchestration → Setup**, or share them across scopes via **Save To Global** / **Save To Character Override**.

### Shared Runtime Settings

**Orchestration → Settings** manages the default API connection and generation preset, mode-specific runtime limits, cross-mode limits (recent assistant turns, tool-call retries, RPM limit), and result injection settings.

## Related Pages

- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for orchestrator agents
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration Presets](/advanced/orchestrator/presets) — global vs. card preset libraries and prompt-preset resolution
- [Workbench](/advanced/workbench/) — unified workspace, AI Assistant, and Change history
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — natural-language customization and run diagnosis
- [Spec mode](/advanced/orchestrator/spec) — fixed pipeline workflow
- [Single Agent mode](/advanced/orchestrator/single) — one-node workflow
- [Agenda mode](/advanced/orchestrator/agenda) — planner-driven dispatch
- [Loop mode](/advanced/orchestrator/loop) — single-agent tool loop
- [Director mode](/advanced/orchestrator/director) — multi-agent takeover with bundled skills
- [Skills overview](/advanced/skills/) — knowledge packs shared across modes
- [Notes](/advanced/orchestrator/notes) — plot-thread tracking for the current chat
- [Card-Bound Presets and Personas](/core/presets/card-bound) — how orchestration configuration travels with a card
:::
