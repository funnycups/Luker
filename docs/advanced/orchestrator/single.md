# Single Agent Mode

::: tip What Single Agent Mode Does
Single Agent (**Single assistant** in Workbench) executes one standalone agent call before the main model replies, injecting a concise reminder, summary, or style constraint into the main prompt with minimal latency and token cost.
:::

::: quick
## Step 1: Save an API Connection Profile {#quick-prerequisites}

1. Open **API Connections** in the top bar and confirm your chat-completion API is connected.
2. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name such as `Fast Helper`, and confirm. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) for details.

## Step 2: Switch to Single Assistant Mode and Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and click **Orchestration** in the left rail.
2. Open the topbar mode selector and choose **Single assistant**.
3. Turn on **Enable orchestration**.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Pick Connection Profile, Preset, and Guidance Prompt {#quick-setup}

1. Open **Orchestration → Settings**, select your saved **Connection profile** under **Default API and prompt preset**, and keep **Generation preset** on **Default (Built-in plugin-only)**.

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

2. Click **Flow** (or **Setup**) and click the single agent node.
3. Fill in **Role prompt** and **Task template** with a focused instruction—for example, paste this into **Role prompt**:

```text
Review the latest user message and active scene. Return 3 short bullet points guiding tone, character motivation, and one continuity detail the main writer must preserve. Output only the bullets.
```

4. Click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so the single agent reads the same cleaned turns. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 5: Send a Message and Verify in the Run Panel {#quick-verify}

1. Return to the main chat and send a message.
2. Watch the floating **Run panel** record a single model call and inject its bullet guidance into the main prompt before the reply streams.

![Floating Run panel displaying live execution before the main reply](/images/run-panel/01-panel-initial.png)
:::

::: full
Single Agent (**Single assistant** in Workbench) is the orchestrator's lightest execution mode: one node, one model call, and one piece of guidance injected into the main model. Reduced to a single node of Spec mode, it fits turns that require only a reminder, a summary, or a style constraint.

## When to use it

- The main chat needs a single out-of-character reminder, world book summary, or writing constraint.
- You want orchestration-result injection at single-call latency and cost.
- You are testing a guidance prompt and verifying injection position before expanding into a larger flow.
- Token budget permits only one extra call per turn.

Use [Loop mode](/advanced/orchestrator/loop) when an agent needs tool calls to query world books or memory, [Spec mode](/advanced/orchestrator/spec) for a fixed multi-stage pipeline, and [Agenda mode](/advanced/orchestrator/agenda) when downstream steps depend on intermediate results.

## Getting started

1. Open **Workbench → Orchestration**, select **Single assistant** in the topbar mode selector, and turn on **Enable orchestration**.
2. Configure the default **Connection profile** and **Generation preset** (**Default (Built-in plugin-only)**) under **Orchestration → Settings**, using a profile saved in [API Connections](/core/connections#saving-connection-profiles).
3. Select the agent in **Flow** or **Setup** and edit its two fields:
   - **Role prompt**: the agent's system prompt defining its role and task.
   - **Task template**: the turn-specific input sent to the agent.

During execution, the agent's output is injected into the main prompt as the orchestration result. Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently (leave **Plugin Requests** unchecked on those rules); if a cleanup rule checks **Alter Outgoing Prompt** to keep saved chat intact, also check **Plugin Requests** alongside the target message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope).

## Relationship to Spec

Single Agent shares its underlying single-node definition with Spec mode. Switching back to **Pipeline** displays the same node ready for adding stages and nodes, keeping existing prompts intact.

## Comparison

| | Single Agent | Spec | Agenda | Loop |
| --- | --- | --- | --- | --- |
| Model calls | One | Several, by stage | Decided by the planner | Decided by the agent |
| Configuration | Two prompt fields | Stage and node editor | Planner and worker pool | System prompt and tool toggles |
| Tool calls | None | None | Used by the planner | Used freely by the agent |
| Flow | Fixed single step | Fixed stages | Dynamic dispatch | Agent decides |
| Best for | Focused single-step guidance | Predictable multi-stage preparation | Dynamic scheduling | Research before writing |

## Writing prompts with AI

[Workbench AI Assistant](/advanced/workbench/ai-assistant) edits Single Agent prompts directly: describe the target guidance, inspect the inline diff card, and undo any turn if needed.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for the agent
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration overview](/advanced/orchestrator/) — shared settings, triggers, and card binding
- [Spec mode](/advanced/orchestrator/spec) — multi-stage fixed pipeline
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — write prompts in natural language
- [Loop mode](/advanced/orchestrator/loop) — single agent with tool calls
:::
