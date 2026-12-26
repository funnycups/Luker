# Director Mode

::: tip What Director Mode Does
Director (**Director team** in Workbench) hands reply generation over to a lead writer and sub-agent team inside the orchestrator that scouts context, drafts, runs voice and continuity reviews, revises, and submits the finished message directly.
:::

::: quick
## Step 1: Save a Cloud Chat-Completion Connection Profile {#quick-prerequisites}

Director requires a cloud chat-completion connection with strong tool calling (local Kobold and Text Generation WebUI backends are unsupported):

1. Open **API Connections** in the top bar and confirm your cloud chat-completion model is connected.
2. Scroll to **Connection Profile → Chat**, click **Create a new connection profile**, enter a name such as `Director Lead`, and confirm. Optionally save a second lower-cost profile such as `Director Scout` for scouting sub-agents. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles).

## Step 2: Switch to Director Team Mode and Enable Orchestration {#quick-enable}

1. Press `Alt+W` (or open wand menu → **Workbench**, or **Extensions → Orchestrator → Open in Workbench**) and click **Orchestration** in the left rail.
2. In the topbar mode selector, pick **Director team**.
3. Turn on **Enable orchestration**. The bundled lead writer and sub-agent team run immediately without editing prompts first.

![Orchestrator enable toggle inside Workbench](/images/orchestrator/orch-toggle.png)

## Step 3: Pick Connection Profile and Built-in `agent-director` Preset {#quick-model}

1. Open **Orchestration → Settings**.
2. Under **Default API and prompt preset**, select your saved **Connection profile** (such as `Director Lead`).

   ![Selecting a saved connection profile in the dropdown](/images/connections/02-plugin-select-profile.png)

3. Leave **Generation preset** on **Default (Built-in agent-director)** so the lead writer's tool-calling loop stays clean. To bring in your own roleplay style or loosening rules without duplicate card/world-book injections, click **Derive from an existing preset** to open **Workbench → AI Assistant** with a prefilled derivation prompt.
4. Optional: click **Flow** and click individual scouting sub-agents to assign your lower-cost profile (`Director Scout`), then click **Save**.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking blocks intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so the lead writer and sub-agents read the same cleaned history. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. To also strip custom thinking tags or formatting noise returned by Director sub-agents before the lead writer reads them, create a rule checking **Plugin Replies**; see [Regex Rule Scope](/extensions/regex/scope).

## Step 5: Send a Message and Verify Direct Takeover {#quick-verify}

1. Return to the main chat and send a message.
2. Watch the floating **Run panel** open automatically and stream scouting, drafting, voice/continuity review, and revision rounds.

![Floating Run panel as a Director run starts](/images/run-panel/01-panel-initial.png)

3. Confirm the finished narrative streams straight into the chat window as the lead writer submits it.

![Completed Director run delivering the final body directly to chat](/images/orchestrator/director-takeover/director-real-final-body.png)
:::

::: full
Director (**Director team** in Workbench) is the orchestrator's takeover mode: the reply for the current turn is written by a writing team inside the orchestrator instead of by the main model. Designed for high-quality long-form roleplay, it scouts context, drafts, runs voice and continuity reviewers against the draft, revises, and submits the final message.

## How it differs from the other modes

| | Spec, Agenda, Loop | Director |
| --- | --- | --- |
| Who writes the reply | The main model, after reading the orchestration result | The lead writer inside the orchestrator |
| What the orchestrator produces | A compact orchestration result | A complete, sendable message |
| Main model involvement | Generates the reply | Bypassed for the turn |
| Best for | Enhancing the main model's existing context | Having a multi-perspective team deliver a finished draft |

The chat window shows the final narrative; drafts, reviews, and revisions stay recorded in the **Run panel** dock and **Workbench → Orchestration → Run**.

## When to use it

- Long-form roleplay where character consistency, voice, and continuity all matter.
- Workflows that benefit from explicit draft → review → revision loops.
- Mixed-model budgets where lower-cost models handle scouting and stronger models handle drafting or review.

Because a Director turn executes multiple tool-calling rounds and sub-agent dispatches, its latency and token cost are higher than single-pass modes.

## How a turn runs

```d2
direction: down

start: "A new turn arrives\nthe main model is not called" {
  shape: oval
  style.fill: "#e8f5e9"
}

loop: "Main agent at the writing desk" {
  style.fill: "#e1f5ff"

  think: "Read the draft so far\nand pick the next move" {
    style.fill: "#fffde7"
  }

  decide: "What is needed?" {
    shape: diamond
  }

  consult: "Consult a sub-agent" {
    style.fill: "#fff3e0"
    pre: "Pre-draft scouting\nintent · recent chat · memory · world book ·\npending notes · what the character knows" {
      style.fill: "#fffde7"
    }
    mid: "Structural sketching\nplot drafts from different angles" {
      style.fill: "#fffde7"
    }
    post: "Post-draft review\nvoice · continuity" {
      style.fill: "#fffde7"
    }
    house: "Post-draft housekeeping\nwrite durable facts to memory · close resolved notes" {
      style.fill: "#fffde7"
    }
  }

  research: "Look something up\nrecent chat · memory · world book · web · notes" {
    style.fill: "#fffde7"
  }

  write: "Draft or revise the body\nextend · patch problem lines · reread" {
    style.fill: "#fffde7"
  }

  finish: "Submit the body" {
    style.fill: "#c8e6c9"
  }

  think -> decide
  decide -> consult: "consult"
  decide -> research: "look up"
  decide -> write: "write"
  decide -> finish: "submit"
  consult -> think: "result returns"
  research -> think: "continue"
  write -> think: "continue"
}

out: "Body posted to the chat" {
  shape: oval
  style.fill: "#f3e5f5"
}

start -> loop.think
loop.finish -> out
```

1. **Scout**: The lead writer checks recent chat, Memory Graph, inactive world book entries, open notes, and web sources as needed to establish current state, character knowledge boundaries, and threads due this turn.
2. **Draft**: It writes a first version of the message.
3. **Review**: A voice reviewer checks dialogue register, character identity, and prose quality; a continuity reviewer checks conflicts against chat history, Memory Graph, and world books, catching characters acting on unlearned information.
4. **Revise**: The lead writer integrates valid feedback and optionally runs another review round.
5. **Submit**: The finished message posts to chat while process logs remain in the **Run panel**.

## The default team

The bundled profile includes roleplay-tuned sub-agents:

- **Pre-draft scouting**: user intent, recent chat, Memory Graph, inactive world book entries, due notes, character knowledge boundaries, and public-IP canon checks.
- **Structure**: plot sketches from multiple angles, runnable in parallel.
- **Post-draft review**: voice and continuity.
- **Post-draft housekeeping**: record durable facts into Memory Graph and close resolved notes.

Sub-agents launch on demand; the lead writer decides whom to dispatch based on the current draft.

## Getting started

1. In **Workbench → Orchestration**, select **Director team** from the mode picker.
2. Under **Settings** (where **Generation preset** defaults to **Default (Built-in agent-director)**) or **Flow** (for individual agents), assign saved API connection profiles and generation presets for the lead writer and sub-agents.
3. Run the bundled prompt for a couple of turns first; when changes are needed, edit through [Workbench AI Assistant](/advanced/workbench/ai-assistant).
4. Chat normally and follow each sub-agent and the final message in the **Run panel** dock or **Orchestration → Run**.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) before picking connections in **Orchestration → Settings** or per-agent overrides in **Flow**.
- **Completion Preset (`agent-director`)**: Keep **Default (Built-in agent-director)** as the baseline for Director's tool-calling loop. Click **View built-in agent-director** to inspect or clone an editable copy, or click **Derive from an existing preset** to strip duplicated card/world-book injections from a roleplay preset while keeping its writing style and anti-cliché rules.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently so the lead writer and sub-agents read cleaned history automatically (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep the saved chat file intact, also check **Plugin Requests** alongside the target message type such as **AI Output**. To strip custom thinking tags or formatting noise returned by sub-agents before the lead writer reads their reports, check **Plugin Replies** in [Regex Rule Scope](/extensions/regex/scope).

## Configuration

### Main agent

- **API preset**: saved connection profile used by the lead writer.
- **Prompt preset**: chat-completion preset shaping context structure and sampling.
- **System prompt**: role, workflow, and stopping condition. Leaving it empty sends an empty instruction; click **Reset to default** to restore the bundled prompt.

### Sub-agents

Each sub-agent defines a name, description, system prompt, and independent API and prompt presets. The description guides when the lead writer dispatches it; the system prompt defines its scouting or review perspective.

### Limits

- Maximum tool-call rounds for the lead writer.
- Maximum concurrent sub-agents.
- Maximum sub-agent launches per turn.

### Interruption

Choose whether interrupting a run keeps the partial message or discards it and restores pre-generation state.

## Preset advice

When building a custom chat-completion preset for the lead writer, disable duplicated injections that the orchestrator already supplies:

- **Turn off**: character card fields, persona, example dialogue, and the preset's world book placeholder.
- **Keep**: chat history, prose style guidance, loosening instructions, and anti-formula instructions, which guide both drafting and review.

## Single-agent iterative writing

To run Director without reviewers, describe the goal in **Workbench → AI Assistant**: remove the sub-agents, retain chat, Memory Graph, and world book tools, and let the lead writer draft, reread, revise, and submit directly. Confirm it stops cleanly across a couple of turns, then save it as a preset.

## Runtime boundaries

- Triggers on ordinary replies, regenerate, swipe, and continue; quiet generation and impersonate bypass Director.
- Requires a cloud chat-completion connection; local Kobold and Text Generation WebUI backends are unsupported.
- Emits the message body directly with no separate orchestration result injection.
- Sub-agents share the lead writer's enabled query tools, execute without nesting further sub-agents, and return their text once a round invokes no tools.
- Lead writer and sub-agents both follow the orchestrator's streaming toggle.
- The message updates in place as the lead writer drafts or patches it; sub-agent output streams in the **Run panel** dock.

## Related pages

- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles for the lead writer and sub-agents
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Orchestration overview](/advanced/orchestrator/) — shared settings, triggers, and card binding
- [Orchestration Presets](/advanced/orchestrator/presets) — preset libraries and prompt-preset resolution
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — edit lead-writer and sub-agent prompts in natural language
- [Skills overview](/advanced/skills/) — knowledge packs bundled with the default Director profile
- [Notes](/advanced/orchestrator/notes) — reading and writing open plot threads
- [Loop mode](/advanced/orchestrator/loop) — single agent researching and producing an orchestration result
:::
