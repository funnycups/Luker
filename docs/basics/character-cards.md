# Character Card Basics

Character cards are one of the most fundamental concepts in Luker. A character card defines everything about an AI character — from name and appearance to personality, speech patterns, and even the world they inhabit. When you chat with the AI, the information in the character card is sent to the AI model, guiding it to roleplay as that character.

## What is a Character Card

Think of a character card as a "character spec sheet." It tells the AI:

- Who to roleplay as
- What kind of person this character is
- What scenario the conversation takes place in
- How the conversation should begin

A character card can be very simple (just a name and a few lines of description) or very complex (with detailed world-building, multiple example dialogues, bound world info, etc.).

## V2 Format

Luker uses character cards that follow the **Character Card V2** specification, a widely adopted community standard. V2 character cards typically exist as `.png` files — the character's portrait image with JSON character data embedded inside. You can also use plain JSON files (`.json`) for import and export.

## Core Fields

### Name

The character's name. The AI will use this name to refer to itself during conversation, and it will be displayed in the chat interface.

### Description

A detailed description of the character, typically including appearance, backstory, identity, and other information. This is the most content-rich field in a character card — the AI uses it to understand who the character is.

### Personality

A summary of the character's personality traits. You can use keywords or short phrases to outline the character's personality, such as "gentle, introverted, loves reading."

### Scenario

The background setting for the conversation. Describes the relationship between the character and the user, and the current environment or situation. For example, "You are an adventurer who encounters this mysterious traveler in a tavern."

### First Message

The first message the character sends in a new chat. This message sets the opening atmosphere and scene. A well-crafted first message helps the AI quickly get into character.

Character cards can have multiple first messages (Alternate Greetings), providing different opening lines. When starting a new chat, users can swipe between these different greetings to choose their preferred starting scenario.

::: tip
The first message sets the opening content and the benchmark for later reply style and length.
:::

### Example Dialogue

A set of example conversations demonstrating the character's speech style and behavior patterns. The typical format is:

```text
<START>
{{user}}: Hey, the weather is really nice today.
{{char}}: *glances up at the sky* Mm... it really is a good day to go out.
```

Example dialogues help the AI learn the character's tone, word choices, and behavioral traits. `<START>` is a conversation separator, and <code v-pre>{{user}}</code> and <code v-pre>{{char}}</code> are placeholders that get replaced with the user's and character's names during actual conversation.

## Import and Export

### Importing Character Cards

You can import character cards in the following ways:

- **From file**: Supports `.png` (images with embedded data) and `.json` formats
- **From URL**: Paste a direct download link to a character card

### Exporting Character Cards

When exporting, the export dialog lets you pick PNG or JSON format and choose the card specification: **V3** by default, **V3 (V2 compatible)** for PNG exports that also include a V2 copy, or **V2** for a pure CCv2 card without V3-only fields. When character-scope skills are installed, you can toggle bundling them in the same dialog.

::: info
Exported character cards include all core field data. If the character card has bound Luker extension data (such as bound presets, orchestration configs), that data is exported as well.
:::

### Replacing a Character Card

Use **Replace / Update** in the character management menu to swap a card for a newer version while keeping chats, assets, and group memberships. Card content comes from the new file, but local bindings — bound chat completion presets, dedicated personas, orchestration config, Memory Graph configuration, and CardApp enablement — are kept from the replaced card. When the new card ships its own version of a binding, Luker asks which one to keep.

After the card is replaced, if a world-book decision is available, a dialog asks what to do: choose **Import new book** to save the new card's embedded world book as a standalone file and bind it, **Keep old book** to re-bind the previously bound book, or **Merge in AI Assistant** to stage both versions in Workbench **AI Assistant** for diff inspection and guided merging.

## Luker's Character Card Extensions

Building on the standard V2 format, Luker adds several practical extensions to character cards. This extension data travels with the card and doesn't affect compatibility with other tools.

### Card-Bound Presets and Personas

Character cards can bind one or more dedicated **chat completion presets** and one or more **user personas**. When you open a chat with this character, Luker adds the card's presets as a Card-bound group in the preset selector and applies the card's default; user personas the card recommends are surfaced the same way.

This solves a common problem: card creators no longer need to ask users to manually import specific presets, nor do they need to put user personas in world info. Card-bound presets are runtime-only — they don't appear in your global preset list and don't overwrite same-named local presets.

See [Preset System](/basics/presets) and [Card-Bound Presets and Personas](/improvements/card-bound-presets) for details.

### Orchestration Config

Character cards can carry dedicated multi-agent orchestration configurations. The orchestrator runs multiple AI agents for plot analysis and planning before response generation, producing orchestration guidance that's injected into the creative AI's context.

Card creators can design custom orchestration workflows for specific characters and export them along with the character card. Users can use these orchestration configs immediately after importing the card.

### Memory Graph Configuration Override

Character cards can override the default Memory Graph configuration: its node types and field definitions. Card creators use this to customize how memories are stored and recalled for a specific character.

## Next Steps

- Learn how [World Info](/basics/world-info) supplements character world-building
- Learn how the [Preset System](/basics/presets) controls AI response behavior
- Learn the basics of [Chat Management](/basics/chat-management)
