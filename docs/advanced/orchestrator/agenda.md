# Agenda Mode

::: tip What Agenda Mode Does
Agenda (**Dispatch** in Workbench) puts a planning agent in charge of a worker pool: it maintains a todo list, dynamically dispatches workers based on intermediate results, and hands off to a finishing agent to synthesize the orchestration result for the main model.
:::

::: quick
## Step 1: Save a Function-Calling Connection Profile {#quick-prerequisites}

Agenda's planner dispatches workers through tool calls, so its model must support function calling (such as OpenAI, Claude, or Gemini):

1. Open **API Connections** in the top bar and confirm your chat-completion API is connected.
2. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name such as `Planner Model`, and confirm. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) for details.

## Step 2: Switch to Dispatch Mode and Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and click **Orchestration** in the left rail.
2. In the topbar mode selector, pick **Dispatch**.
3. Turn on **Enable orchestration**. The bundled planner and worker pool run immediately out of the box.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Set Connection Profile, Preset, and Run Limits {#quick-model}

1. Open **Orchestration → Settings**.
2. Under **Default API and prompt preset**, pick your saved function-calling **Connection profile** and keep **Generation preset** on **Default (Built-in plugin-only)**.

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

3. Confirm safe limits for **Maximum planner rounds**, **Maximum concurrent agents**, and **Maximum total calls**.
4. Optional: click **Flow** to inspect the dispatcher and worker pool or assign a faster saved connection profile to individual workers, then click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking tags intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so the planner and workers read the same cleaned turns. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 5: Send a Message and Inspect Dispatch Rounds {#quick-verify}

1. Return to the main chat and send a message.
2. Watch the floating **Run panel** group worker executions by dispatch round and click any tool-call card to inspect what the planner requested and received.
3. Confirm the finishing agent emits the orchestration brief before the main model writes the reply.

![Expanded worker dispatch and tool result inside the Run panel](/images/run-panel/03-panel-tool-expanded.png)
:::

::: full
Agenda (**Dispatch** in Workbench) organizes orchestration around a planning agent. The planner maintains a todo list, decides from intermediate outputs which workers to call, how often, and when to wrap up, and concludes with a finishing agent that combines the accepted work into an orchestration result.

## When to use it

Agenda fits workflows where:

- Certain checks run only conditionally, such as launching a constraint audit only when user input crosses a boundary.
- The next worker depends on intermediate output rather than a predetermined sequence.
- One coordinator needs to orchestrate several specialized worker agents dynamically.

In Spec mode, a fixed stage table chooses which nodes execute; in Agenda mode, the planning agent decides at runtime.

## How it works

```d2
direction: down

start: "A new turn arrives" {
  shape: oval
  style.fill: "#e8f5e9"
}

loop: "Planner-driven dispatch" {
  style.fill: "#e1f5ff"

  driver: "Planner\nread completed work · update the todo list ·\ndispatch workers · decide when to wrap up" {
    style.fill: "#fffde7"
  }

  pool: "Worker pool" {
    style.fill: "#fff3e0"
    a: "Scene summary" {
      style.fill: "#fffde7"
    }
    b: "World book constraints" {
      style.fill: "#fffde7"
    }
    c: "Plot planning" {
      style.fill: "#fffde7"
    }
    d: "Review" {
      style.fill: "#fffde7"
    }
  }

  driver -> pool: "dispatch one or more (in parallel)"
  pool -> driver: "results return; replan if needed"
}

finalizer: "Finishing agent writes the result" {
  style.fill: "#c8e6c9"
}

out: "Injected into the main prompt" {
  shape: oval
  style.fill: "#f3e5f5"
}

start -> loop.driver
loop.driver -> finalizer: "wrap up"
finalizer -> out
```

1. The planner reads recent chat history and the latest user message.
2. It maintains a todo list tracking completed and pending tasks.
3. It selects one or more workers from the worker pool and assigns tasks.
4. It reads returned outputs, updates the list, and decides whether to dispatch again or wrap up.
5. Once finished, the designated finishing agent combines results into an orchestration result for the main model.

Workers run on demand: whether, how often, and in what order they execute are decided dynamically by the planner.

## The default flow

The bundled profile includes a planner and a worker pool:

- **Scene summary**: user intent, current tension, and likely directions.
- **World book constraints**: active entries that matter this turn and the style rules they impose.
- **Plot planning**: the next beat and decision points, preserving causality and character independence.
- **Review**: continuity, character drift, missing constraints, and causality checks.
- **Finishing**: synthesize accepted outputs into a concise orchestration brief.

The planner dispatches multiple workers in parallel when appropriate and replans from their results; the finishing agent executes once at the end.

## Getting started

1. In **Workbench → Orchestration**, select **Dispatch** from the mode picker.
2. Under **Orchestration → Settings**, assign a saved function-calling **Connection profile** from [API Connections](/core/connections#saving-connection-profiles), keep **Default (Built-in plugin-only)**, and set limits for planner rounds, concurrency, and total calls.
3. In **Flow** or **Setup**, review the dispatcher's role prompt and task template alongside each worker's description, prompt, and optional model override.
4. Chat normally and follow planning rounds and worker outputs in the **Run panel** dock or **Orchestration → Run**.

To adjust the workflow, describe the goal in [Workbench AI Assistant](/advanced/workbench/ai-assistant) to update the dispatcher or worker pool with an inline diff.

## Editor

**Flow** and **Setup** configure the dispatcher's connection profile, generation preset, role prompt, and task template alongside the worker pool, where each worker defines its own role prompt, task template, and optional model overrides.

Because the dispatcher calls workers via tool calling, its connection must support function calling (such as OpenAI, Claude, or Gemini). Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently (leave **Plugin Requests** unchecked on those rules); when a cleanup rule checks **Alter Outgoing Prompt** to keep saved chat intact, also check **Plugin Requests** alongside the target message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope).

## Limits

Agenda enforces three run limits:

- Maximum planner rounds.
- Maximum concurrent workers.
- Maximum total worker calls in one run.

Reaching any limit terminates dispatch and proceeds to wrap up.

## Converting between Spec and Agenda

The editor can copy the agent pool between Spec and Agenda modes. Agent definitions move across; scheduling logic is mode-specific:

- Copying from Spec to Agenda removes fixed stage order, so the planner prompt must specify dispatch rules.
- Copying from Agenda to Spec requires arranging the worker pool into fixed stages manually.

## Run panel

The **Run panel** dock and **Workbench → Orchestration → Run** group execution by dispatch round. Expand any worker card inside a round to inspect thinking, inputs, and outputs.

Key signals when reviewing a run:

- A dispatcher selecting the wrong worker or skipping a required step points to refining worker descriptions or planner instructions.
- Repeated dispatches on the same task indicate missing stop criteria in the planner prompt.
- Omitted details in the final brief point to adjustments in the finishing agent's prompt.

Click **Export trace** to download the complete run as JSON.

## Settings

- **Maximum planner rounds**: scheduling rounds permitted for the planner.
- **Maximum concurrent agents**: workers running in parallel.
- **Maximum total calls**: total worker invocations allowed in one run.
- **Planner API and prompt presets**: saved connection profile and chat-completion preset used by the planner.
- **Planner system prompt and task template**: dispatch rules and turn inputs.
- **Finishing agent**: agent that produces the final orchestration result.
- **Worker pool**: prompt, model, and role definition for each worker.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save function-calling connection profiles
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration overview](/advanced/orchestrator/) — shared settings, triggers, and card binding
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — revise the planner and pool in natural language
- [Spec mode](/advanced/orchestrator/spec) — default fixed-stage pipeline
- [Loop mode](/advanced/orchestrator/loop) — single-agent tool loop
- [Custom tools](/advanced/orchestrator/custom-tools) — extend workers with custom capabilities
:::
