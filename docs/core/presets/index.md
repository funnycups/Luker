# Preset System

::: tip What Presets Do
Control how the AI writes—combining sampling parameters and the ordered prompt structure sent on each turn—independently from your active API connection.
:::

::: quick
## Step 1: Open the Preset Panel and Pick or Import a Preset {#quick-open}

1. Open the **Presets** drawer on the top bar.
2. Select an existing preset from the **Chat Completion Presets** dropdown, or click **Import preset** and pick a `.json` preset file from your computer.

## Step 2: Adjust Sampling Sliders {#quick-sampling}

1. Set **Temperature** (for example `0.8`–`1.0` for varied roleplay prose, or `0.3`–`0.6` for tighter rule adherence).
2. Set **Max Response Tokens** (for example `1024`–`2048` so long replies finish cleanly).

## Step 3: Edit, Toggle, or Reorder Prompts {#quick-prompts}

1. Scroll down to the **Prompts** list.
2. Flip any entry's right-side toggle switch to enable or disable it, click the edit icon to edit its prompt text, or drag rows up and down to adjust their assembly position (placing key style rules close to **Chat History** gives them stronger weight).

![Prompt manager: draggable list of entries](/images/presets/prompt-manager.png)

## Step 4: Save Your Preset, Edit with AI, and Verify {#quick-verify}

1. Click **Update current preset** in the top toolbar to overwrite the selected preset, or click **Save preset as** and enter a new name to keep the original intact.
2. To edit prompt entries, tune sampling parameters, or derive `plugin-only` / orchestrator presets in natural language with inline diffs and undo, click the **AI** button on the **Presets** toolbar or open [AI Assistant](/advanced/workbench/ai-assistant).
3. Switch between presets and confirm prompt entries and sampling sliders change immediately while your active [API Connection](/core/connections) stays connected.
:::

::: full

## Preset Decoupling

Luker separates connection parameters from generation settings into two independent layers:

- **Connection Profile** — stores API source, endpoint, credentials, model, proxy, and caching options.
- **Chat Completion Preset** — stores prompt entries, prompt order, and sampling parameters.

Switching a preset keeps your API connection intact, and switching a connection profile keeps your prompt setup intact. Presets imported from SillyTavern retain generation settings while connection fields stay isolated in [API Connections](/core/connections). See [Preset Decoupling](/operations/architecture/preset-decoupling).

## Prompt Manager

The **Prompts** section manages every prompt block sent to the model and the exact order in which they assemble.

### Prompt Entries

Common entries include:

- **Main Prompt** — primary system instructions governing overall behavior.
- **Character Description** and **Character Personality** — fields from the active character card.
- **Scenario** and **Example Dialogue** — scene background and sample turns.
- **World Info** — insertion slots for activated lorebook entries.
- **Chat History** — recent conversation turns.
- **Author's Note** — chat-level or character-level guidance (see [Author's Note](/core/chat/authors-note)).
- **Post-History Instructions** — late-stage instructions placed after chat history.

Toggle each entry on or off or click its edit button to customize content.

### Prompt Order

Models weight instructions near the end of the prompt more strongly, so critical style or behavior rules are commonly placed close to **Chat History**. Drag rows to reorder them:

![Prompt manager: draggable list of entries](/images/presets/prompt-manager.png)

Each row displays its token count and enable switch. Entries marked with `*` belong to the active preset; built-in entries such as `Main Prompt`, `Char Description`, and `World Info (before)` mark standard assembly slots.

### Prompt Groups

Organize related prompt entries into collapsible named groups to keep large presets readable. See [Prompt Groups](/core/presets/prompt-groups).

## Sampling Parameters

| Parameter | Role |
|---|---|
| **Temperature** | Controls randomness: higher values increase variety; lower values keep output tighter and more deterministic |
| **Top P** | Nucleus sampling restricting token selection to the smallest set reaching cumulative probability `P` |
| **Top K** | Restricts token selection to the top `K` highest-probability candidates |
| **Max Response Tokens** | Caps tokens generated per reply |
| **Frequency Penalty** | Reduces repetition of tokens proportional to how often they already appear |
| **Presence Penalty** | Encourages introducing fresh tokens and topics |

::: info Provider-Specific Parameters
Available sliders adapt to the active API source. For example, Claude Extended Thinking mode fixes temperature on the provider side.
:::

## Import, Export, and Preset Groups

- **Export preset** — downloads the active preset as JSON with API connection credentials stripped automatically.
- **Import preset** — loads JSON presets into your local preset selector.
- **Preset Groups** — organize large preset libraries into collapsible groups inside the selector. See [Preset Groups](/core/presets/preset-groups).

## Card-Bound Presets and Associated World Info

- **Card-Bound Presets** — character cards can embed dedicated presets surfaced under a **Card-bound** group at the top of the selector while that character is active, traveling with PNG/JSON card exports. See [Card-Bound Presets & Personas](/core/presets/card-bound).
- **Preset-Associated World Info** — link lorebooks to a preset so matching world books activate automatically whenever you switch to that preset. See [Preset-Associated World Info](/core/presets/world-info).

## Editing Presets with AI

Click the **AI** button on the **Chat Completion Presets** toolbar or open **Workbench → AI Assistant** to explain parameters, edit prompt entries and ordering, diff against a reference preset, derive background or orchestration presets, or extract long rule blocks into skills. Every edit displays an inline unified diff with **Undo**. See [AI Assistant](/advanced/workbench/ai-assistant).

## Related Pages

- [Prompt Groups](/core/presets/prompt-groups)
- [Preset Groups](/core/presets/preset-groups)
- [Preset-Associated World Info](/core/presets/world-info)
- [Card-Bound Presets & Personas](/core/presets/card-bound)
- [Preset Decoupling](/operations/architecture/preset-decoupling)

:::
