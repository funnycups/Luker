# Spec Mode

::: tip What Spec Mode Does
Spec (**Pipeline** in Workbench) runs a fixed sequence of worker and review stages before the main model writes, synthesizing scene state, world rules, and plot guidance into a compact orchestration result injected into the main prompt.
:::

::: quick
## Step 1: Save an API Connection Profile {#quick-prerequisites}

1. Open **API Connections** in the top bar and confirm your chat-completion API is connected.
2. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a profile name such as `Fast Pipeline`, and confirm. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) for details.

## Step 2: Select Pipeline Mode and Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and click **Orchestration** in the left rail.
2. In the topbar mode selector, pick **Pipeline** (the default mode).
3. Turn on **Enable orchestration**. The bundled multi-stage workflow is ready to run without editing prompts first.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Set Connection Profile and Built-in Preset {#quick-model}

1. Switch to **Orchestration → Settings**.
2. Under **Default API and prompt preset**, select your saved **Connection profile**.

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

3. Keep **Generation preset** on **Default (Built-in plugin-only)** so worker and review stages output structured handoffs reliably. Switch to **Follow active main preset** or click **Derive from an existing preset** only when a node needs custom prompt instructions.
4. Optional: click the **Flow** tab and select any individual node (such as the review or synthesize node) to assign a stronger saved connection profile for that node alone, then click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so every pipeline stage reads the same cleaned history. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. To also strip custom thinking tags or formatting noise from worker outputs before handoff to downstream stages, create a rule checking **Plugin Replies**; see [Regex Rule Scope](/extensions/regex/scope).

## Step 5: Send a Message and Watch Stages Execute {#quick-verify}

1. Return to the main chat and send a message.
2. Watch the floating **Run panel** stream each stage in sequence (Distill → Ground → Plan → Review → Combine).
3. Expand any stage card to verify its output, and confirm the final synthesized guidance finishes before the main model writes the reply.

![Streaming stage execution inside the floating Run panel](/images/run-panel/02-panel-streaming.png)
:::

::: full
Spec (**Pipeline** in Workbench) is the orchestrator's default mode. It splits preparation into a fixed sequence of stages, each containing one or more nodes, and finishes by combining their output into an orchestration result for the main model. Predictable and reusable, Spec mode serves as a steady starting point for long-form roleplay.

## How it works

Stages run strictly in order; each stage starts after the preceding stage finishes. Within a stage, nodes run either serially or in parallel.

```d2
direction: right

start: "A new turn arrives" {
  shape: oval
  style.fill: "#e8f5e9"
}

s1: "Distill (serial)" {
  style.fill: "#e1f5ff"
  distiller: "Summarize scene state\nand user intent" {
    style.fill: "#fffde7"
  }
}

s2: "Ground (parallel)" {
  style.fill: "#e1f5ff"
  lorebook: "Read the active\nworld book constraints" {
    style.fill: "#fffde7"
  }
  guard: "Block report-style and\nobservation-style prose" {
    style.fill: "#fffde7"
  }
}

s3: "Plan (parallel)" {
  style.fill: "#e1f5ff"
  planner: "Plan the next beat" {
    style.fill: "#fffde7"
  }
  recall: "Surface relevant memory" {
    style.fill: "#fffde7"
  }
}

s4: "Review (serial)" {
  style.fill: "#e1f5ff"
  critic: "Audit the previous stage" {
    shape: diamond
    style.fill: "#fff3e0"
  }
}

s5: "Combine (serial)" {
  style.fill: "#e1f5ff"
  synth: "Write the orchestration result" {
    style.fill: "#c8e6c9"
  }
}

out: "Injected into the main prompt" {
  shape: oval
  style.fill: "#f3e5f5"
}

start -> s1
s1 -> s2
s2 -> s3
s3 -> s4
s4 -> s5: "approve"
s4 -> s3: "send back with notes" {
  style.stroke-dash: 3
}
s5 -> out
```

Each node runs one LLM call with one prompt template. Two node types exist:

- **Worker nodes** perform a specific task such as summarizing the scene, reading world book entries, or planning the next beat.
- **Review nodes** inspect the immediately preceding stage and either approve it or send named nodes back for another attempt.

The final stage combines the accepted outputs into the orchestration result injected into the main model's prompt.

## The default pipeline

The bundled profile provides a ready-to-run pipeline:

1. **Understand the scene**: summarize user intent, current tension, and likely directions for downstream nodes.
2. **Establish constraints**: read active world book entries in parallel for rules and style limits this turn must obey, while checking for data-like, report-style prose.
3. **Plan and recall**: plan the next beat and select relevant Memory Graph entries in parallel.
4. **Review**: verify the plan against established facts, character consistency, and world rules, returning responsible nodes for revision when conflicts appear.
5. **Synthesize**: turn accepted outputs into a concise orchestration result.

To reshape the pipeline, describe the target workflow in [Workbench AI Assistant](/advanced/workbench/ai-assistant) and inspect the inline diff card.

## Editor

Open **Workbench → Orchestration** and inspect the **Flow** and **Setup** views. **Flow** displays stages and node topology for direct inspection and editing, while **Setup** manages the preset library, structure, and tools. Each node references an agent preset containing a role prompt, a task template, and optional API connection and generation preset overrides.

Nodes support distinct models: assign a fast, low-cost profile to summarizing and planning nodes and a stronger profile to synthesis and review nodes.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) before selecting global defaults in **Orchestration → Settings** or per-node overrides in **Flow**.
- **Completion Preset**: Keep **Default (Built-in plugin-only)** for clean structured output across worker and review nodes; switch to **Follow active main preset** or click **Derive from an existing preset** only when a node needs specific prompt instructions.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so pipeline nodes read cleaned turns automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the target message type such as **AI Output**. To clean custom thinking tags or formatting noise returned by worker nodes before downstream stages read them, check **Plugin Replies** in [Regex Rule Scope](/extensions/regex/scope).

### Review nodes

A review node audits only the immediately preceding worker stage and returns one of two decisions:

- **Approve**: proceed to the next stage.
- **Request a rerun**: name the nodes that need another attempt and state the reasons; those nodes execute again and re-enter review.

The rerun limit defaults to `2`; setting it to `0` restricts the review node to approve or fail.

## Common tasks

| Goal | How |
| --- | --- |
| Plan before writing | Describe "two stages: plan the next beat, then write the orchestration result" in **AI Assistant** |
| Keep characters in voice | Keep the default data-like prose check, or ask for a node that blocks meta commentary and report-style narration |
| Reuse one pipeline across cards | Save to the global preset scope |
| Use distinct pipelines per card | Select the card, open **AI Assistant**, and update that character's orchestration override |
| Reduce cost or latency | Assign smaller models, remove nodes, or switch to [Single Agent mode](/advanced/orchestrator/single) |
| Iterate on one pipeline | Resume saved **AI Assistant** sessions across reloads |
| Move to another device | Export the preset JSON from **Setup** and import it on the target device |

## Run panel

The **Run panel** dock and **Workbench → Orchestration → Run** display execution stage by stage. Expand any card to inspect a node's thinking, output, and tool calls.

Key signals when reviewing a run:

- Nodes executing more than once indicate a review node sent them back.
- Stage output mismatches show where an upstream prompt needs tighter formatting.
- Missing turn requirements in the final orchestration result point to synthesizer prompt adjustments.

Click **Export trace** to save the complete run as JSON.

## Settings

- **Maximum node iterations**: maximum internal iterations permitted for a single node.
- **Maximum review reruns**: defaults to `2`; `0` disables reruns.
- **Per-node API and chat-completion presets**: empty slots inherit the global orchestration settings in **Orchestration → Settings**.
- **Data-like prose check**: built-in default node that blocks prose written like an observation log or parameter table; remove it from the flow when unneeded.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for pipeline nodes
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration overview](/advanced/orchestrator/) — shared settings, triggers, and card binding
- [Orchestration Presets](/advanced/orchestrator/presets) — global vs. card preset libraries
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — edit the pipeline in natural language
- [Single Agent mode](/advanced/orchestrator/single) — one-node workflow
- [Agenda mode](/advanced/orchestrator/agenda) — planner-driven dynamic dispatch
- [Loop mode](/advanced/orchestrator/loop) — single-agent tool loop
- [Custom tools](/advanced/orchestrator/custom-tools) — extend nodes with custom capabilities
:::
