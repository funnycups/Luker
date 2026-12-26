# Preset World Info

::: tip What Preset World Info Does
Preset World Info binds one or more World Info lorebooks directly to a completion preset so switching presets activates the matching world books automatically.
:::

## Binding World Info to a Preset

1. Open the **Presets** drawer on the top bar.
2. Select the target preset from the **Chat Completion Presets** dropdown (for example a fantasy RP preset).
3. Locate the **Associated World Info** multi-select control inside the preset settings panel and select one or more World Info books (for example `Eldoria`).
4. Click **Update current preset** in the top toolbar to save the binding into the preset.

## Verifying Automatic Activation

1. Switch to a different preset in **Chat Completion Presets**, then switch back to the preset you edited.
2. Open **Worlds/Lorebooks** in the top bar—or send a chat turn and inspect [World Info Trace](/core/world-info/trace)—to confirm the bound World Info book activates automatically alongside manually enabled and character-bound books.

## Common Scenarios

- **Fantasy**: High temperature paired with a fantasy lorebook covering magic systems and factions.
- **Modern urban**: Balanced sampling parameters paired with a modern setting lorebook.
- **Sci-fi**: Lower temperature paired with interstellar lore and technology definitions.

## Layering with Manual and Character World Info

- **Manually activated World Info** stays active across preset switches.
- **Character card World Info** activates with the selected character independently.
- **Preset-associated World Info** layers on top automatically whenever its owning preset is selected.

Enable always-on books manually, bind character lore to character cards, and bind scenario-specific books to presets.

## Integration with Other Features

- [Card-Bound Presets & Personas](/core/presets/card-bound): Character cards can bind a preset, and that preset can bind World Info, forming a complete Character Card → Preset → World Info chain.
- [Preset Decoupling](/operations/architecture/preset-decoupling): Preset World Info operates independently of API connection profiles.

## Related Pages

- [Presets](/core/presets/) — Preset fundamentals
- [World Info Basics](/core/world-info/) — Lorebook triggers and binding scopes
- [Card-Bound Presets & Personas](/core/presets/card-bound) — Binding presets and personas to character cards
