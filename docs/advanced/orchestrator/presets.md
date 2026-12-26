# Orchestration Presets

::: tip What Orchestration Presets Do
Each orchestration mode maintains separate global and character-card preset libraries that store role prompts, sub-agents, tools, and run limits while referencing API connections and chat-completion presets by name.
:::

::: quick
## Step 1: Save API Connection Profiles Referenced by Presets {#quick-prerequisites}

Orchestration presets reference API connections by name:

1. Open **API Connections → Connection Profile → Chat** in the top bar.
2. Click **Create a new connection profile**, enter a name, and save every model connection you plan to bind inside an orchestration preset. See [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles).

## Step 2: Create or Switch an Orchestration Preset {#quick-setup}

1. Press `Alt+W` (or open wand menu → **Workbench**) and click **Orchestration → Setup**.
2. Locate the preset bar at the top of **Setup** (it shows the library for whichever execution mode is currently active in the topbar selector).

![Orchestration preset bar inside Workbench Setup](/images/orchestrator-presets/01-director-default.png)

3. Click **Duplicate** to clone the active preset under a new name (such as `Slow Dense Scene`) without modifying `Default`, or click **New** to seed a clean factory preset.
4. Click **Flow** or **Settings** to edit role prompts, tools, per-agent **Connection profile** bindings, and **Generation preset** bindings (**Default (Built-in plugin-only)** for Spec, Agenda, and Loop; **Default (Built-in agent-director)** for Director; or click **Derive from an existing preset** to adapt an existing roleplay preset).

   ![Selecting a saved connection profile inside a plugin dropdown](/images/connections/02-plugin-select-profile.png)

5. Click **Save** to write changes into the active orchestration preset.

## Step 3: Bind a Preset to the Current Character Card (Optional) {#quick-card-bind}

1. With the target character loaded, open **Workbench → Orchestration → Setup**.
2. Click **Save To Character Override** (or select an entry under the **Character** group in the preset dropdown).
3. If a popup lists referenced chat-completion presets that are not yet embedded on the card, click **Embed all** so the card exports ready to run on another device.

## Step 4: Sync Cleanup Regex for Plugin Requests (If Used) {#quick-regex}

If your cleanup regex script checks **Alter Outgoing Prompt** (keeping status bars or thinking tags intact in the saved chat file while stripping them from the main prompt), add **Plugin Requests** so every orchestration preset reads the same cleaned turns. Rules with **Ephemerality** unchecked already rewrite the saved chat file permanently—leave **Plugin Requests** unchecked on those rules.

1. Open **Extensions** → **Regex** in the top bar.
2. Click the edit icon on each cleanup script that checks **Alter Outgoing Prompt**.
3. Confirm **AI Output** is checked under **Affects**, keep **Alter Outgoing Prompt** checked under **Ephemerality**, and check **Plugin Requests** under **Plugin Messages**.

   ![Checking AI Output and Plugin Requests in Regex Editor](/images/regex/03-regex-scope-options.png)

4. Click **Save**. See [Regex Rule Scope](/extensions/regex/scope) for the full checkbox matrix.

## Step 5: Verify Switching and Scope Activation {#quick-verify}

1. Pick another entry from the preset bar dropdown and confirm **Flow** and **Settings** reload its configuration immediately.
2. Switch to another character card and back to confirm your character-scoped preset activates automatically.
:::

::: full
Each orchestration mode (`Spec`, `Agenda`, `Loop`, `Director`) keeps its own **preset library** at global and character-card scope:

- **Global** — presets stored in extension settings, available across chats.
- **Character card** — presets stored on the character card itself, travelling with the card on export.

An orchestration preset stores everything inside that mode's workflow setup—role prompts, tool flags, sub-agents, planner configuration, run limits, and result injection settings—while referencing chat-completion presets and API connections by name for runtime resolution.

::: tip Per-mode libraries
Each execution mode has a distinct workflow structure, so switching execution modes displays that mode's dedicated preset library.
:::

## The Preset Bar

The preset bar sits at the top of **Workbench → Orchestration → Setup**:

![Preset bar — director mode](/images/orchestrator-presets/01-director-default.png)

Available actions:

- **Dropdown** — lists every preset in the current mode and scope. Selecting an entry loads its configuration into the workspace.
- **New** — creates a preset from the factory defaults for the active mode.
- **Duplicate** — clones the active preset under a new name and activates the clone.
- **Rename** — changes the preset name while preserving references.
- **Delete** — removes the preset. Deleting the active preset activates the next entry in the list; deleting the last entry re-seeds `Default` from factory defaults on next read.
- **Import / Export** — transfers presets in portable JSON format. Importing prompts for a name and adds the preset to the active library; exporting downloads the active preset.

Changes made in **Flow**, **Setup**, or **Settings** write to the active preset when saved.

## Global vs. Character-Card Scope

With no character loaded, the preset bar displays the global library for the active mode.

When a character is loaded, the dropdown splits into **Character** and **Global** groups:

- **Character preset selected** — the card's preset runs for this character while the global active preset stays inactive for this chat.
- **Global preset selected** — the global active preset runs for this chat while the card's library stays stored on the card for switching back anytime.

Switching groups writes the card's active slot immediately and persists with the card across export and import. Saving an edit while a card preset is selected creates the card library if it does not yet exist.

::: info Card export includes its preset library
Exporting a character card packages the card's orchestration preset library so importing it on another device carries the same presets.
:::

## How Orchestration Presets Relate to Prompt and API Presets

An orchestration preset operates alongside chat-completion presets and API connection profiles:

| Layer | Controls | Storage |
|---|---|---|
| Orchestration preset | Sub-agents, tools, planning agent, Loop budgets, system prompts, result injection | Extension settings or character card |
| Chat-completion preset | Token budget, samplers, prompt order, instruction rules | Chat-completion preset library or card-bound presets |
| API connection profile | Endpoint, model, API key | [API Connections](/core/connections#saving-connection-profiles) |

An orchestration preset references a chat-completion preset and an API connection profile **by name**. For example, a Director preset can route its review sub-agent through a stronger model and prompt preset while keeping scouting agents on a fast connection. Switching the active orchestration preset changes only the orchestration layer while the main chat's prompt preset and connection profile stay unchanged.

Two orchestration presets—such as `Interrogation Pace` and `Dense Narrative`—can share the same prompt preset and connection profile while using different sub-agents, planner instructions, and injection depth.

### Linkage with Connection Profiles, Presets, and Regex

- **API Connection Profile**: Save connection profiles in [API Connections — Saving Connection Profiles](/core/connections#saving-connection-profiles) before binding them by name to orchestration defaults or individual agents.
- **Completion Preset & Derivation**: Unpinned agents resolve to **Default (Built-in plugin-only)** in Spec, Agenda, and Loop modes, or **Default (Built-in agent-director)** in Director mode. Click **Derive from an existing preset** in **Orchestration → Settings** to adapt an existing roleplay preset into a streamlined agent preset via **Workbench → AI Assistant**.
- **Regex Scope**: Cleanup rules with **Ephemerality** unchecked already rewrite the saved chat file permanently (leave **Plugin Requests** unchecked on those rules). When a cleanup rule checks **Alter Outgoing Prompt** to keep saved chat intact, also check **Plugin Requests** alongside the target message type such as **AI Output** in [Regex Rule Scope](/extensions/regex/scope) so every orchestration preset reads cleaned history.

## Agent Prompt-Preset Resolution Order

When an orchestration preset binds an agent to a chat-completion preset by name (`Sonnet · slow critique`, `Haiku · fast`, etc.), runtime lookup checks locations in order:

1. The active character's card-bound presets—any preset embedded on the card under that name wins.
2. Your local chat-completion preset library.
3. The global runtime setting in **Orchestration → Settings**, defaulting to **Built-in · agent-director** in Director mode or **Built-in · plugin-only** in Spec, Agenda, and Loop modes (or using the active main preset when set to **Follow active main preset**).

Card-first lookup lets an exported character card ship with its recommended prompt presets and take precedence over same-named local presets for that character. Built-in presets and **Follow active main preset** resolve at runtime and stay outside the card's unembedded preset check.

When a character is loaded, the **Card-bound** group at the top of each agent's preset picker inside **Workbench → Orchestration** lists embedded card presets alongside local presets.

## Embedding Referenced Presets on Character Commit

Committing an orchestration profile to the current character card runs a preflight check on agent prompt-preset references to find presets not yet embedded on the card. Save via **Save To Character Override** under **Orchestration → Setup**, or update the card's orchestration override through **Workbench → AI Assistant**.

When unembedded references exist, a summary popup lists them with three actions:

- **Embed all** — copy each referenced local preset onto the card so the orchestration profile exports ready to run.
- **Save names only** — store the orchestration profile as-is; recipients lacking matching local presets fall back to the runtime default for those agents.
- **Cancel** — abort the commit.

See [Card-Bound Presets & Personas](/core/presets/card-bound) for managing card slots and connection-field stripping.

## The `Default` Preset

`Default` behaves like any other preset and can be renamed, edited, or deleted. Deleting every preset in a library re-seeds `Default` from factory defaults the next time the library is read.

## Common Workflows

- **Multiple presets for one card** — save a fast, low-cost preset for everyday scenes and a denser preset for climactic turns under character scope, then switch from the dropdown.
- **Promote a card preset to global** — export the card's active preset, switch to global scope, and import the JSON so every chat can use it.
- **Experiment safely** — click **Duplicate** on the active preset, edit the copy, and switch back to the original from the dropdown if needed.
- **Ship a tuned workflow with a card** — edit under character scope, confirm the card preset is active in the dropdown, embed referenced prompt presets, and export the card.

## Related Pages

- [API Connections](/core/connections#saving-connection-profiles) — save API connection profiles referenced by orchestration presets
- [Regex Rule Scope](/extensions/regex/scope) — apply cleanup regex scripts to **Plugin Requests**
- [Spec mode](/advanced/orchestrator/spec) — fixed stages; each Spec preset defines a stage and node layout
- [Agenda mode](/advanced/orchestrator/agenda) — planner-driven; each Agenda preset defines a planner and worker pool
- [Loop mode](/advanced/orchestrator/loop) — single-agent loop; each Loop preset defines an agent profile
- [Director mode](/advanced/orchestrator/director) — takeover mode; each Director preset defines a lead writer and sub-agent team
- [Workbench AI Assistant](/advanced/workbench/ai-assistant) — edit global and character-bound orchestration profiles in natural language
- [Card-Bound Presets and Personas](/core/presets/card-bound) — how character-scope presets travel with the card on export
:::
