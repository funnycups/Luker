# World Info Basics

::: tip What World Info Does
Organizes world-building, NPCs, locations, and rules into modular entries that inject into the prompt only when matching keywords appear or constant activation is enabled.
:::

::: quick

## Step 1: Create a Lorebook and Add an Entry {#quick-create}

1. Click **World Info** (book icon) in the top bar.
2. Click the `+` button next to the lorebook selector to create a new lorebook (for example `Eldoria Lore`), or pick an existing lorebook from the dropdown.
3. Click **New Entry** to add your first entry and fill in the core fields:
   - **Title / Memo**: `Sunken Watchtower`
   - **Primary Keywords**: `watchtower, sunken watchtower, northern river bend` (comma-separated words that trigger the entry)
   - **Strategy**: leave as **Normal** (blue dot — injects only when a keyword matches), or click to switch to **Constant** (green dot — always injects)
   - **Content**: write the fact block the model should read, for example:

```text
The Sunken Watchtower sits half-submerged past the northern river bend of Eldoria Forest. Its cracked signal bell still resonates when Shadowfangs cross the stone ford at dusk.
```

![World Info editor showing a newly created Sunken Watchtower entry with keywords, strategy, and content](/images/world-info/01-create-entry.png)

::: tip Draft or Batch-Edit Entries with AI
Click the **AI** button on the **World Info** toolbar to create, expand, or batch-edit lorebook entries in natural language through [AI Assistant](/advanced/workbench/ai-assistant) with line-level diffs and undo.
:::

## Step 2: Activate the Lorebook in Your Chat {#quick-bind}

Choose where the lorebook should stay active:
- **Current character only (recommended for character lore)**: open **Character Management**, select the character, click **More... → Link to World Info**, choose `Eldoria Lore`, and click **OK**.
- **Current chat only**: open **Character Management → Chat Lore** and add one or more lorebooks.
- **All characters globally**: inside **World Info**, select the lorebook in **Active World(s) for all chats**.

## Step 3: Verify Activation {#quick-verify}

1. Send a chat message mentioning one of your keywords (such as `Let's scout the sunken watchtower before dusk.`).
2. Reopen **World Info**, find the `Sunken Watchtower` entry, and click **Trace activation source** in the entry header (see [World Info Activation Trace](/core/world-info/trace)) to confirm the latest scan shows **Activated** and matched `sunken watchtower`.

:::

::: full

## Entry Structure

Open **World Info** in the top bar to browse lorebooks and manage entries:

![World Info entry editor showing keywords, strategy, position, and content](/images/world-info/01-create-entry.png)

Each entry contains core matching and placement fields:

- **Primary Keywords** — case-insensitive words or regular expressions that activate the entry when found within scan depth.
- **Optional Filter** — secondary keywords paired with logical rules to narrow activation to specific combinations.
- **Content** — the text injected into the prompt upon activation.
- **Strategy** — **Normal** (keyword-triggered), **Constant** (always injected), or **Vectorized** (matched via vector similarity).
- **Position, Depth, and Order** — controls where the entry lands in the assembled prompt (before/after character definitions, before/after Author's Note, or at a specific chat **Depth** and role) and its relative priority (**Order**).
- **Trigger %** — activation probability from `0` to `100%` after keyword matching passes.

## Global Scan and Budget Settings

Expand **Global World Info/Lorebook activation settings** in **World Info** to control how scanning operates across active lorebooks:

![Global World Info activation settings expanded showing Scan Depth, Context %, Budget Cap, and Max Recursion Steps](/images/world-info/02-global-settings.png)

- **Scan Depth** — how many recent messages are checked for keywords. Larger values catch earlier references while activating more entries.
- **Context %** and **Budget Cap** — caps the share and token ceiling reserved for activated entries.
- **Max Recursion Steps** — limits recursive chaining when activated entry bodies trigger additional entries.

::: tip Core Rules as Constant Entries
Set foundational world rules or key relationships to **Constant** so they remain injected regardless of scan depth.
:::

## Activation Strategies

### Keyword Matching

Activates an entry when message text within **Scan Depth** matches a **Primary Keywords** literal or regular expression (and passes any **Optional Filter**).

### Constant

Always injects the entry into the prompt with no keyword match required.

### Probability Activation

Applies **Trigger %** (`0–100%`) after keyword matching succeeds, useful for random encounters or intermittent lore.

### Recursive Scanning

When an entry activates, its **Content** enters the keyword scan buffer so matching keywords inside it can chain-activate related entries:

```d2
direction: right

MSG: "Recent message:\n\"I'm going to the Elven Forest to find Aestralar\""
EA: "Entry A: Elven Forest\nKeywords: elf / forest" {
  style.fill: "#e1f5ff"
}
EB: "Entry B: Aestralar\nKeywords: Aestralar" {
  style.fill: "#fff3e0"
}
EC: "Entry C: Ancient Pact\nKeywords: pact" {
  style.fill: "#fff3e0"
}
EA_BODY: "A's content mentions\n\"Aestralar guards the ancient pact\""

MSG -> EA: "matches keyword 'elf'"
EA -> EA_BODY
EA_BODY -> EB: "recursive scan hits 'Aestralar'"
EA_BODY -> EC: "recursive scan hits 'pact'"
```

## Binding Scopes

Multiple lorebook scopes can stay active simultaneously and participate in the same scan:

- **Global World Info** — enabled under **Active World(s) for all chats** for every character.
- **Character-Bound World Info** — linked via **Character Management → Character Lore** or **More... → Link to World Info**, active only for that character.
- **Chat Lorebook** — linked to a specific chat session via **Chat Lore**; a single chat can bind multiple lorebooks at once.
- **Persona Lorebook** — linked to an active user persona (see [Persona Management](/core/characters/personas)).
- **Preset-Associated World Info** — automatically activates when switching to a linked chat completion preset (see [Preset-Associated World Info](/core/presets/world-info)).

## Luker World Info Capabilities

- **Activation Chain Tracing** — click **Trace activation source** on any entry header to inspect which keyword, message, recursion loop, and rule triggered or skipped that entry. See [World Info Activation Trace](/core/world-info/trace).
- **Search Tools Entries** — [Search Tools](/extensions/search-tools) can run pre-request web searches and store structured results in the shared `__SEARCH_TOOLS__` lorebook with generated keywords.
- **Memory Graph Projection** — [Memory Graph](/advanced/memory-graph) projects memory nodes into managed World Info entries that participate in standard prompt assembly.
- **Undo Support** — deleting a World Info entry raises an undo toast for immediate recovery.

## Related Pages

- [World Info Activation Trace](/core/world-info/trace)
- [Preset-Associated World Info](/core/presets/world-info)
- [Character Card Basics](/core/characters/cards)
- [Preset System](/core/presets/)

:::
