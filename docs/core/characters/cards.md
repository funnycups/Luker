# Character Card Basics

::: tip What Character Cards Do
Define an AI character's identity, appearance, personality, opening scene, and optional world books, presets, personas, orchestration configs, and skills inside a portable PNG or JSON card.
:::

::: quick

## Option A: Import an Existing Character Card {#quick-import}

1. Click **Character Management** in the top bar (if a character editor is already open, click **Select/Create Characters** to return to the roster).
2. Click **Import Character from File** and select a `.png` or `.json` character card from your device, or click **Import Character from External URL** and paste a direct card link.
3. Click the newly imported character in the roster to open a chat with it.

## Option B: Create a New Character from Scratch {#quick-create}

1. Open **Character Management** and click **Create New Character**.
2. Fill in the core fields in the character editor:
   - **Name**: for example `Lyra`
   - **Description**: appearance, role, background, and speech habits
   - **First message**: the opening scene that starts every new chat

![Create New Character form in Character Management](/images/character-cards/03-create-new-character.png)

3. Click **Advanced Definition** to add **Personality summary**, **Scenario**, and **Examples of dialogue** (separate example blocks with `<START>` and use <span v-pre>`{{user}}`</span> and <span v-pre>`{{char}}`</span>):

```text
<START>
{{user}}: Have you finished mapping the eastern tower?
{{char}}: *folds the charcoal sketch neatly* Almost. One staircase leads nowhere on paper, which usually means a hidden door.
```

![Advanced Definition modal showing Personality summary, Scenario, Examples of dialogue, Creator's Notes, and Character's Note](/images/character-cards/02-advanced-definitions.png)

4. Close **Advanced Definition**; Luker saves edits automatically.
5. Optional bindings on the same panel:
   - Link a lorebook: click **More... → Link to World Info**.
   - Bind a chat completion preset: click **More... → Bind Current Chat Completion Preset**.
   - Attach a user persona: open **Connected Personas** (see [Persona Management](/core/characters/personas)).

::: tip Draft or Edit Character Cards with AI
Click the **AI** button on the **Character Management** toolbar to draft descriptions, alternate greetings, or character edits directly through [AI Assistant](/advanced/workbench/ai-assistant) with diff preview and undo.
:::

## Verify {#quick-verify}

Click the character in **Character Management** to confirm its **First message** appears in the chat window; if you added **Alternate Greetings**, use the left/right arrows on the opening message to switch between them before replying.

:::

::: full

## Card Format

Luker supports Character Card V2 and V3 cards stored as `.png` images with embedded JSON metadata or as standalone `.json` files.

## Core Fields

Open **Character Management** and select a character to edit its main fields:

![Character Management panel showing core character fields and action controls](/images/character-cards/01-character-editor.png)

- **Name** — displayed in the chat header and used by the model to refer to itself.
- **Description** — detailed appearance, backstory, identity, and traits.
- **First message** — the opening message of a new chat, setting initial scene, tone, and reply length.
- **Alternate Greetings** — additional opening scenes selectable via swipe arrows when starting a new chat.
- **Tags** — labels for filtering and organizing large character libraries.

Click **Advanced Definition** to edit secondary definitions:

![Advanced Definition modal showing Personality summary, Scenario, Examples of dialogue, Creator's Notes, and Character's Note](/images/character-cards/02-advanced-definitions.png)

- **Personality summary** — concise trait keywords or short summary phrases.
- **Scenario** — current situation, setting, and relationship context with the user.
- **Examples of dialogue** — sample turns demonstrating voice, pacing, and formatting:

```text
<START>
{{user}}: Hey, the weather is really nice today.
{{char}}: *glances up at the sky* Mm... it really is a good day to go out.
```

`<START>` separates sample blocks; <span v-pre>`{{user}}`</span> and <span v-pre>`{{char}}`</span> substitute with the active persona and character names during prompt assembly.

- **Creator's Notes** — author guidance shown in the editor for users.
- **Character's Note** — per-character depth-injected note stored on the card.

## Import, Export, and Replacement

### Importing Character Cards

- **Import Character from File** — loads `.png` cards with embedded metadata or `.json` files.
- **Import Character from External URL** — fetches a card directly from a download URL.

### Exporting Character Cards

Click **Export and Download** to choose PNG or JSON format and select a specification: **V3** (default), **V3 (V2 compatible)** for PNG cards carrying both V3 and V2 metadata, or **V2** for pure CCv2 output. When character-scope skills are installed, toggle bundling them in the same dialog.

::: info Exported Extension Data
Exported cards carry all core fields together with bound Luker extensions—including card-bound presets, character-dedicated personas, orchestration configs, Memory Graph overrides, and bundled skills.
:::

### Replacing a Character Card

Open **More... → Replace / Update** to upgrade a card to a newer file while preserving existing chats, assets, and group memberships. Card text updates from the new file while local bindings—bound chat completion presets, character-dedicated personas, orchestration config, Memory Graph configuration, and CardApp enablement—carry over from the existing card. When the incoming card carries its own copy of a binding, Luker prompts you to choose which copy to keep.

If a world-book decision applies after replacement, choose **Import new book** to save and bind the new card's embedded lorebook, **Keep old book** to retain the previous binding, or **Merge in AI Assistant** to stage both versions in **Workbench → AI Assistant** for diff review and guided merging.

## Luker Character Card Extensions

Luker embeds optional extension data inside standard card files while keeping cards compatible with SillyTavern.

### Card-Bound Presets and Personas

Character cards can embed dedicated chat completion presets and character-dedicated user personas. Opening the character adds embedded presets under a **Card-bound** group in the preset selector, applies the card default, and activates linked or character-dedicated personas automatically. See [Card-Bound Presets & Personas](/core/presets/card-bound) and [Persona Management](/core/characters/personas).

### Orchestration Config

Character cards can carry dedicated multi-agent orchestration configurations that run pre-generation analysis and scene planning immediately after import. See [Orchestrator](/advanced/orchestrator/).

### Memory Graph Configuration Override

Character cards can define custom Memory Graph node types and field definitions tailored to that character's world and story structure. See [Memory Graph](/advanced/memory-graph).

## Related Pages

- [Persona Management](/core/characters/personas)
- [Card-Bound Presets & Personas](/core/presets/card-bound)
- [World Info Basics](/core/world-info/)
- [Preset System](/core/presets/)
- [Chat Management](/core/chat/management)

:::
