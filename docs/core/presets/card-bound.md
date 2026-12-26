# Card-Bound Presets & Personas

::: tip What Card-Bound Presets & Personas Do
Character cards can embed recommended chat completion presets and default personas directly inside the card so importing a card applies its intended sampling, prompt structure, and persona automatically—with API credentials always stripped on write.
:::

::: quick
## Step 1: Activate the Character and Local Preset {#quick-select}

1. Open **Character Management** in the top bar and select the character card you want to package.
2. Open the **Presets** drawer on the top bar and select the local chat completion preset you want shipped with this card.

![Character Management panel showing Export, Connected Personas, and More dropdown](/images/character-cards/01-character-editor.png)

## Step 2: Bind the Current Preset to the Card {#quick-bind}

1. Return to **Character Management**, open the **More** dropdown beside the character portrait, and click **Bind Current Chat Completion Preset**.
2. If a card slot with the same name already exists, confirm whether to overwrite it. Luker strips all API keys, endpoints, and proxy credentials automatically before writing the slot to the card.

## Step 3: Manage Multiple Slots or Set the Default (Optional) {#quick-manage}

1. Open the **More** dropdown and click **Manage Bound Chat Completion Presets**.
2. Use the bottom selector to add additional local presets, click **Set as default** on the primary slot, click **Update from local** after editing a local copy, or click **Delete** to remove a slot.
3. To remove every bound preset at once, click **Clear Bound Chat Completion Preset** from the **More** dropdown.

## Step 4: Bind a Persona and Export the Card {#quick-export}

1. To attach a recommended or character-dedicated persona, open **Persona Management** (see [Persona Management](/core/characters/personas)) and lock or link the persona to this character.
2. Click **Export and Download** in **Character Management** and export the card as PNG or JSON; all bound presets and personas travel inside the card file.

## Step 5: Verify {#quick-verify}

Switch to another character and switch back; open the **Presets** drawer → **Chat Completion Presets** and confirm a **Card-bound** group appears at the top with your default slot selected automatically.
:::

::: full
## Overview

Card authors can ship a character with one or more recommended chat completion presets and a default persona so the card runs under the intended sampling and prompting shape immediately after import. Built on [Preset Decoupling](/operations/architecture/preset-decoupling), connection fields are stripped on write so exported cards never contain API keys or endpoints.

## Character Cards Carrying Recommended Presets

A character card can embed any number of chat completion presets, each with its own name and body. When loading a character with embedded presets, Luker:

1. Renders a **Card-bound** group at the top of the chat completion preset selector listing every preset shipped with the card.
2. Lists your local presets underneath in a **Local** group.
3. Automatically selects the card's **default** preset when one is marked.

Card-bound presets apply at runtime for that character only while keeping your global preset library and same-named local presets untouched. Switching characters removes the **Card-bound** group from the selector.

::: info Connection Fields Are Always Stripped
Every preset stored on a card passes through the [Preset Decoupling](/operations/architecture/preset-decoupling) field classifier: API endpoint, key, model, proxy password, and other connection fields are removed on write. Loading a card-bound preset applies sampling and prompt-structure fields only.
:::

## Binding the Current Preset to a Character

Open the character-management dropdown beside the character portrait and choose **Bind Current Chat Completion Preset**. Luker adds the active preset to the card's embedded set and marks it as the default.

- When the preset name is new to the card, it is added as a new slot.
- When a slot with the same name already exists, Luker prompts to confirm overwriting that card copy with the active settings.

If the currently active preset is already a **Card-bound** slot, Luker shows an info notice because no local preset is selected for promotion.

## Managing Bound Presets

**Manage Bound Chat Completion Presets** opens a per-character dialog listing all card-bound slots:

- **Set as default** — Choose which slot Luker selects automatically when opening the character.
- **Overwrite from current** — Replace the slot body with the currently active preset while keeping the slot name.
- **Update from local** — Refresh the slot body from a same-named local preset (enabled when a matching local preset exists).
- **Delete** — Remove the slot; deleting the default clears the default assignment until another slot is set.

Use the bottom selector to add a new slot from any local preset whose name is not already embedded on the card.

## Clearing All Bound Presets

**Clear Bound Chat Completion Preset** removes all embedded slots from the current character after one confirmation step.

## Editing a Bound Preset in Place

While a **Card-bound** preset is active in the selector, edits made in Prompt Manager, sampler sliders, prompt groups, or extension flags apply to that character's embedded copy. Click **Update current preset** to save changes back to the card slot while leaving same-named local presets unchanged.

To save the edited body as a standalone local preset, click **Save preset as** and enter a new name.

::: tip Transparent Prompt Manager and AI Assistant Editing
Prompt Manager and Workbench **AI Assistant** edits to an active card-bound preset write directly back to the card slot with no extra commit step.
:::

## Orchestrator Agent Presets Read from the Card First

Multi-agent orchestrator profiles reference each agent's chat completion preset by name. When a character with card-bound presets is loaded, name resolution checks card slots first, then local presets, and finally the global default—allowing an exported card with an orchestrator override to run end-to-end without separate preset imports.

**Save To Character Override** under **Workbench** → **Orchestration** → **Setup** checks all referenced preset names before saving. When any referenced preset is missing from the card, Luker offers:

- **Embed all** — Copy every referenced local preset body into the card so the orchestrator profile exports self-contained.
- **Save names only** — Persist preset names only; recipients without matching local presets fall back to the runtime default.
- **Cancel** — Abort the save.

## Character Cards Carrying Default Personas

A character card can bind one or more recommended or character-dedicated personas (see [Persona Management](/core/characters/personas) for full binding and dedicated persona setup):

- When no persona is currently active, Luker switches to the card's recommended persona.
- When another persona is active, Luker alerts you to align with the card's recommendation or keep your current persona.

Bound and character-dedicated personas travel inside the character card on export and restore on import.

## Import and Export Round-Trip

Bound presets, bound or character-dedicated personas, and orchestrator overrides are stored inside character card data. Standard PNG or JSON character export carries all of them, and standard import restores them automatically.

## Related Pages

- [Persona Management](/core/characters/personas) — Lock personas to characters and create character-dedicated personas that export with cards
- [Preset Decoupling](/operations/architecture/preset-decoupling) — Field classifier that strips API credentials from card-bound presets
- [Orchestration Presets](/advanced/orchestrator/presets) — How orchestrator profiles resolve preset names and embed them via Save To Character Override
- [Preset World Info](/core/presets/world-info) — Bundle World Info lorebooks with presets
:::