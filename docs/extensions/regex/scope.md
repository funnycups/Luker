# Regex Rule Scope

::: tip What Rule Scope Decides
Checkbox combinations in **Affects**, **Plugin Messages**, and **Ephemerality** determine whether a regex rule rewrites the saved chat file, the rendered chat display, the main outgoing prompt, plugin request inputs, or plugin reply outputs.
:::

## Interactive Scope Simulator

Toggle any combination of **Affects**, **Plugin Messages**, and **Ephemerality** checkboxes—or load a preset scenario—to see which pipelines run directly, receive pre-cleaned saved chat text, or stay inactive.

<RegexScopeSimulator />

::: quick
## Step 1: Open the Rule's Scope Checkboxes {#quick-open}

1. Open **Extensions** → **Regex**.
2. Click the edit button on an existing regex rule (or click **+ Global** to create one).
3. Scroll to the bottom of **Regex Editor** to locate **Affects**, **Plugin Messages**, and **Ephemerality**.

![Regex Editor scope and ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Step 2: Apply the Exact Checkboxes for Your Goal {#quick-scenarios}

### Scenario A: Strip Status Bars or Thinking Tags from Main Prompt and Plugins (Keep Visible in Chat) {#quick-scenario-plugins}

Use this specifically when your rule checks **Alter Outgoing Prompt** to keep the saved chat file intact while hiding status bars or thinking tags from the main model. Because the saved chat remains untouched, background plugins—[Memory Graph](/advanced/memory-graph), [Multi-Agent Orchestrator](/advanced/orchestrator/), [TTS NPC Dialogue Attribution](/extensions/tts/npc-attribution), [AI Illustration](/extensions/image-generation), and [Search Tools](/extensions/search-tools)—still read raw saved text until **Plugin Requests** is also checked:

- **Check**: **AI Output** (under **Affects**), **Plugin Requests** (under **Plugin Messages**), **Alter Outgoing Prompt** (under **Ephemerality**).
- **Leave unchecked**: **Alter Chat Display**, **Plugin Replies**.

### Scenario B: Format Chat Display Only (Leave Saved History and Prompts Untouched) {#quick-scenario-display}

- **Check**: **AI Output** (under **Affects**), **Alter Chat Display** (under **Ephemerality**).
- **Leave unchecked**: **Alter Outgoing Prompt**, **Plugin Requests**, **Plugin Replies**.

### Scenario C: Permanently Delete Unwanted Tags from Saved Chat Files {#quick-scenario-chatfile}

Because this rewrites the saved chat file once on generation, both main prompts and plugin requests automatically read the cleaned saved text. Leave **Plugin Requests** unchecked (checking **Plugin Requests** turns off saved-file rewriting):

- **Check**: **AI Output** (under **Affects**).
- **Leave unchecked**: **Alter Chat Display**, **Alter Outgoing Prompt**, **Plugin Requests**, **Plugin Replies**.

### Scenario D: Clean Sub-Agent and Plugin Replies (for example Multi-Agent Orchestrator) {#quick-scenario-plugin-reply}

Use this to strip custom thinking tags or formatting noise from assistant text returned by plugins—such as [Multi-Agent Orchestrator](/advanced/orchestrator/) sub-agent outputs—before downstream stages or the main agent consume it:

- **Check**: **Plugin Replies** (under **Plugin Messages**).
- **Leave unchecked**: All message types under **Affects**, **Plugin Requests**, **Alter Chat Display**, **Alter Outgoing Prompt**.

::: warning Avoid Ticking Both Display and Outgoing Prompt Together
Checking **Alter Chat Display** and **Alter Outgoing Prompt** at the same time runs the regex twice on every message, wasting performance with no extra benefit. When you want both chat display and outgoing prompts rewritten and do not need to keep the uncleaned text in the saved chat file, leave both unchecked (Scenario C) so the rule rewrites the saved message once.
:::

## Step 3: Save and Verify {#quick-verify}

1. Click **Save** at the bottom of **Regex Editor**.
2. Send one chat turn, then open **User Settings** → **Inspector** (Request Inspector) and inspect the outgoing main prompt or plugin request payload to confirm the matched text was rewritten in the target lane.
:::

::: full
## Pipeline Data Flow

```d2
direction: down

MSG: "Chat Message" {
  style.fill: "#e1f5ff"
  style.font-size: 20
}

CHAT: "Saved Chat File" {
  style.fill: "#fff3e0"
  style.font-size: 20
}

UI: "Chat Display" {
  style.fill: "#e8f5e9"
  style.font-size: 20
}

PROMPT: "Main Prompt" {
  style.fill: "#e8f5e9"
  style.font-size: 20
}

PREQ: "Plugin Requests" {
  style.fill: "#f3e5f5"
  style.font-size: 20
}

PREP: "Plugin Replies" {
  style.fill: "#fce4ec"
  style.font-size: 20
}

MSG -> CHAT: "No scoped target ticked"
CHAT -> UI: "Alter Chat Display"
CHAT -> PROMPT: "Alter Outgoing Prompt"
CHAT -> PREQ: "Plugin Requests + Message Type"
PREQ -> PREP: "Plugin Replies"
```

![Regex Editor scope and ephemerality checkboxes](/images/regex/03-regex-scope-options.png)

## Affects

| Option | Behavior |
|---|---|
| **User Input**, **AI Output**, **Slash Commands**, **World Info**, **Reasoning** | Filters execution to the ticked message types. When all message types and **Plugin Replies** are unticked, the rule stays stored without running. **World Info** runs when **Alter Outgoing Prompt** or **Plugin Requests** is ticked. |
| **Plugin Requests** | Processes text entering a plugin request: chat floor text, plugin-composed messages, and World Info entries. Applies to **User Input**, **AI Output**, and **World Info** ticked under **Affects**. |
| **Plugin Replies** | Processes assistant text returned by a plugin request, including [Multi-Agent Orchestrator](/advanced/orchestrator/) sub-agent outputs before handoff to downstream stages or the main agent. Runs even when no message type is ticked under **Affects**. |
| **Min Depth**, **Max Depth** | Restricts matching by message depth (`0` = latest message, `1` = previous message). Applies to every lane except **Plugin Replies**. Blank or `-1` on **Min Depth** includes messages continued via Continue. |

## Ephemerality

| Option | Behavior |
|---|---|
| **Alter Chat Display** | Rewrites text rendered in the chat UI while leaving the chat file untouched. |
| **Alter Outgoing Prompt** | Rewrites the outgoing prompt sent to the main chat model while leaving the chat file untouched. |
| Neither ticked, with **Plugin Requests** and **Plugin Replies** unticked | Rewrites the saved chat file directly and irreversibly when messages are generated or saved. |

## Combination Rules

- **Saved chat file mutation**: A rule mutates the saved chat file only when **Alter Chat Display**, **Alter Outgoing Prompt**, **Plugin Requests**, and **Plugin Replies** are all unticked. Because downstream main prompts and plugins read the already-cleaned saved file, leave **Plugin Requests** unticked on permanent-cleanup rules; ticking **Plugin Requests** switches the rule into scoped mode and stops saved-file rewriting.
- **Syncing `Alter Outgoing Prompt` cleanup rules to plugins**: When a rule checks **Alter Outgoing Prompt** so saved chat history remains intact (for example keeping visual status cards visible on screen) while cleaning text sent to the main model, background plugins still read raw saved messages. Check **Plugin Requests** alongside the relevant message type such as **AI Output** so [Memory Graph](/advanced/memory-graph), [Multi-Agent Orchestrator](/advanced/orchestrator/), [TTS NPC Dialogue Attribution](/extensions/tts/npc-attribution), [Image Generation](/extensions/image-generation), and [Search Tools](/extensions/search-tools) receive the same cleaned context.
- **Cleaning Multi-Agent Orchestrator sub-agent responses**: Every sub-agent call in [Multi-Agent Orchestrator](/advanced/orchestrator/) runs through the plugin reply lane. Check **Plugin Replies** (leaving **Affects** message types and **Ephemerality** unticked) to strip custom thinking tags or formatting noise from sub-agent replies before they are passed to downstream stages or the main agent.
- **Avoid ticking both `Alter Chat Display` and `Alter Outgoing Prompt` together**: Checking both runs the regex twice per message—once when rendering chat UI and again when assembling every outgoing prompt—wasting performance with no benefit unless you specifically need to keep the raw text preserved in the saved chat file. To rewrite both chat display and outgoing prompts cleanly, leave both unchecked so the rule mutates the saved message once.
- **Independent plugin lanes**: **Plugin Requests** and **Plugin Replies** operate independently of **Ephemerality** checkboxes; ticking **Alter Chat Display** or **Alter Outgoing Prompt** keeps active plugin lanes enabled.
- **Collapsible reasoning blocks**: To render thinking tags as a collapsible section, configure **Advanced Formatting** → **Reasoning Formatting** in [Reasoning Formatting](/core/chat/reasoning-formatting).

## Related Pages

- [Regex Basics](/extensions/regex/) — Create, test, optimize, and import/export regex scripts
- [Plugin-Registered Regex](/extensions/regex/provider) — Register runtime regex rules from plugin code
- [Reasoning Formatting](/core/chat/reasoning-formatting) — Configure collapsible reasoning blocks
- [Extension API Reference — Chat and State](/development/extension-api/chat-and-state) — Regex execution from a plugin's perspective
:::
