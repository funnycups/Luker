# CardApp

A CardApp is a small application that loads with a character card and places status panels, action buttons, mini-games and story choices in the chat interface. It belongs to the card: it loads when you switch to that character, unloads when you leave, and leaves other characters untouched.

## What you can build

- **Status panels** that show affinity, stamina, quest progress or inventory as the story changes.
- **Action buttons** named for the setting in place of the generic toolbar.
- **Mini-games** such as text-adventure choices, dice or card components.
- **Custom interfaces** that present information with the same layout, palette and voice as the world.

CardApp state is stored in the current chat, so it survives switching chats and reopening the character.

## How to build one

Use [CardApp Studio](/features/cardapp/studio): describe the result you want, and Studio generates the interface, writes it to the card, and shows a live preview. For a complete project from an empty card, see [Isekai Survival Log](/features/cardapp/walkthrough/isekai).

::: tip Development environment
Studio provides a code editor, live preview and AI assistance. For custom logic, the interfaces and conventions are in the [Card Developer Guide](/development/card-developers).
:::

## Related pages

- [CardApp Studio](/features/cardapp/studio) — Full environment for developing and debugging CardApps
- [Build a CardApp from Scratch](/features/cardapp/walkthrough/) — End-to-end walkthroughs with sample CardApps
- [Workbench](/features/workbench) — Unified AI Assistant for character card and world book editing
- [Card Developer Guide](/development/card-developers) — Complete CardApp API reference and development docs
- [State System](/features/state-system) — Character state and chat state
