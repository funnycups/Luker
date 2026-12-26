# CardApp

::: tip What CardApp Does
A CardApp embeds a custom interface—such as status panels, action buttons, or mini-games—inside a character card so it loads automatically with that character and persists state per chat.
:::

::: quick
## Step 1: Prepare a Character Card and Connection Profile {#quick-prepare}

1. Open **API Connections** and confirm you have a saved tool-calling Chat Completion profile (see [Saving Connection Profiles](/core/connections#saving-connection-profiles)).
2. Open **Character Management**, select an existing card, or click **Create New Character** and enter a card name.

## Step 2: Open CardApp Studio {#quick-open}

1. Open **Workbench** (`Alt+W` or wand menu → **Workbench**) → **Extensions** → **CardApp** (or **Extensions** → **CardApp** when Workbench is off).
2. Click **CardApp Studio** to launch the three-panel workspace for the active character.

![Studio overview: AI chat on the left, live preview in the middle, code editor on the right](/images/cardapp-studio/studio-overview.png)

## Step 3: Describe Your Interface and Approve Edits {#quick-build}

1. In the left AI chat box, describe the panel you want—for example:

   ```text
   Enable CardApp on this character and add a top status bar displaying Day, Stamina, and Gold synced with chat state variables.
   ```

2. Send the message, review each proposed file diff in the confirmation dialog, and click approve.
3. For complete multi-turn sample projects, follow [Isekai Survival Log](/advanced/cardapp/walkthrough/isekai) or [Victorian Case File](/advanced/cardapp/walkthrough/victorian).

## Step 4: Verify Live Preview {#quick-verify}

After approval, the center chat preview reloads automatically and renders the live CardApp panel; switching away and back to this character restores the CardApp and its per-chat state.

![Center panel: the abyss-walker CardApp running live](/images/cardapp-studio/studio-preview.png)
:::

::: full
## Overview

A CardApp is a small application packaged with a character card that renders status panels, action buttons, mini-games, and story choices inside the chat interface. It belongs to the card: switching to that character loads the CardApp, leaving unloads it, and other characters remain unaffected.

## What You Can Build

- **Status panels** tracking affinity, stamina, quest progress, or inventory as the story unfolds.
- **Action buttons** styled and named for the world in place of generic controls.
- **Mini-games** such as text-adventure choices, dice rollers, or card components.
- **Custom interfaces** presenting world state in the same layout, palette, and tone as the setting.

CardApp state is stored in the current chat and persists across chat switches and page reloads.

## How to Build One

Open [CardApp Studio](/advanced/cardapp/studio) to describe the target interface, review AI-generated edits, write them directly to the card, and inspect the live preview. For a complete build from an empty card, see [Isekai Survival Log](/advanced/cardapp/walkthrough/isekai).

::: tip Development Environment
Studio provides a code editor, live preview, and AI assistance. For custom JavaScript logic and runtime APIs, see the [Card Developer Guide](/development/card-developers).
:::

## Related Pages

- [CardApp Studio](/advanced/cardapp/studio) — Full-screen environment for building and debugging CardApps
- [Build a CardApp from Scratch](/advanced/cardapp/walkthrough/) — End-to-end walkthroughs with sample CardApps
- [Workbench](/advanced/workbench/) — Unified workspace and Quick Setup
- [AI Assistant](/advanced/workbench/ai-assistant) — Character card and world book editing with AI
- [Card Developer Guide](/development/card-developers) — Complete CardApp API reference and authoring conventions
- [State System](/core/macros/state-system) — Character state and chat state
:::