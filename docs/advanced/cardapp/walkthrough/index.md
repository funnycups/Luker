# Build a CardApp from Scratch

::: tip What These Walkthroughs Cover
End-to-end sample projects showing how to describe a CardApp in plain language inside CardApp Studio, review AI-proposed edits, and produce a playable character card with live UI panels.
:::

::: quick
## Step 1: Configure Studio's AI Connection First {#quick-prereq}

1. Open **API Connections**, connect a tool-calling Chat Completion model (such as Claude or GPT-5), click **Create** in the **Connection Profile** toolbar, enter a profile name, and click **Save** (see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).
2. Open **Workbench** (`Alt+W`) → **API & Presets** → **CardApp Studio** (or **Extensions** → **CardApp**), select your saved Connection Profile, and keep **Default (Built-in plugin-only)** as the generation preset.

## Step 2: Pick a Walkthrough and Follow Every Step {#quick-pick}

### Starter Project: Isekai Survival Log {#quick-isekai}

Build a Western low-magic survival card with a 4-cell top status bar (`Day`, `Stamina`, `Hunger`, `Mood`), bound world book, and optional scene illustrations:

- Start here: [Walkthrough: Isekai Survival Log](/advanced/cardapp/walkthrough/isekai)

![Final result screenshot](/images/walkthrough/isekai/step-08-end-to-end.png)

### Full Subsystem Project: Victorian Case File {#quick-victorian}

Build an 1888 London detective card combining custom Memory Graph case node types, Loop Multi-Agent Orchestration, a card-bound world book, and a live `"Current Case"` panel:

- Start here: [Build a Character Card with Memory Graph and Multi-Agent Orchestration](/advanced/cardapp/walkthrough/victorian)

![CardApp panel after two turns: suspects, clues, and forensic sites appearing](/images/walkthrough/victorian/step-06b-cardapp-turn2.png)

## Step 3: Verify {#quick-verify}

Finish either walkthrough to obtain a playable character card whose live CardApp panel updates automatically after each turn.
:::

::: full
## Choosing a Walkthrough

[CardApp Studio](/advanced/cardapp/studio) builds a complete card from a plain-language brief: you describe the result, Studio proposes each change, and writes it after you confirm. Both walkthroughs produce a playable character card with a panel that updates alongside the conversation.

| Example | Genre | What It Sets Up | Start Here If |
| --- | --- | --- | --- |
| [Isekai Survival Log](/advanced/cardapp/walkthrough/isekai) | Western low-magic survival RP | Top status bar for day, stamina, hunger, and mood, plus a world book and optional scene illustrations | Building a working CardApp quickly |
| [Victorian Case File](/advanced/cardapp/walkthrough/victorian) | 1888 London detective card | Memory Graph node types, Multi-Agent Orchestrator, card-specific world book, and a panel driven by case-state entries | Combining CardApp with Memory Graph and Orchestrator |

Both walkthroughs follow the same loop: Studio proposes edits, you review and approve them, and the live preview reloads immediately.

## Related Pages

- [CardApp](/advanced/cardapp/) — CardApp overview
- [CardApp Studio](/advanced/cardapp/studio) — Full-screen authoring workspace reference
- [Card Developer Guide](/development/card-developers) — CardApp runtime API and authoring conventions
:::