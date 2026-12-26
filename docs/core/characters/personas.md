# Persona Management

::: tip What Persona Management Does
Define your roleplay identity—name, avatar, background description, injection position, and optional lorebook—and switch automatically across chats or ship character-dedicated personas directly inside character cards.
:::

::: quick

## Step 1: Create and Configure Your Persona {#quick-create}

1. Click **Persona Management** (user profile icon) in the top bar.
2. Click **Create** to add a new persona (or click the `+` avatar tile to create one from an image file), enter your roleplay name (for example `Alden`), and select it in the left list.

![Persona Management drawer with Alden selected as a Royal Cartographer](/images/personas/01-persona-panel.png)

3. Write your identity and background inside **Persona Description**, matching the example shown above:

```text
Alden is a 29-year-old royal cartographer from the Citadel of Oakhaven, tasked with charting the shifting borders of Eldoria Forest. He carries a leather-bound survey journal, a brass compass etched with ward-runes, and a battered storm lantern.
```

4. Under **Position**, pick where the description enters the prompt—**In Story String / Prompt Manager** works for most presets, or pick **In-chat @ Depth** to insert it at a fixed chat depth.
5. Under **Connections**, choose when this persona activates:
   - **Default**: applies automatically to all new chats.
   - **Chat**: locks the persona to the currently open chat only.

## Step 2: Bind and Export a Character-Dedicated Persona {#quick-dedicated}

1. Open the target character's chat first (for example **Seraphina**), then open **Persona Management** and select the persona you want to bind (for example **Kael**).
2. Under **Connections**, click **Character**.
3. In the **Keep Global Persona?** dialog for **Seraphina**, click **Character Only** to embed the persona inside the character card and remove it from your global list (or click **Keep Global** to keep a global copy too).

![Keep Global Persona dialog while binding Kael to character Seraphina](/images/personas/02-dedicated-persona-export.png)

4. To inspect or switch personas connected to **Seraphina** (such as **Alden** and **Kael**) at any time, open **Character Management** and click **Connected Personas**.

![Persona Connections popup in Character Management listing Alden and Kael linked to Seraphina](/images/personas/03-character-connected-personas.png)

5. To share the card with its dedicated persona included, open **Character Management**, select the character, and export the character card as PNG or JSON—importing that file on another Luker instance restores the dedicated persona automatically.

## Step 3: Verify {#quick-verify}

1. Send a chat message and confirm `Alden` (or your chosen persona name and avatar) appears on the user bubble.
2. Switch to another character, then switch back to **Seraphina** to confirm the bound persona auto-activates.

:::

::: full

## Creating and Switching Personas

Open **Persona Management** from the top bar to view your persona roster on the left and the active **Current Persona** editor on the right.

- Click **Create** to generate a persona with a placeholder avatar, or use the avatar upload tile (`+`) to create a persona directly from an image file.
- Click any persona entry in the list to switch to it immediately.
- Use the search box, `A-Z` / `Z-A` sort selector, pagination bar, and **Toggle grid view** button to browse large rosters.
- Under **Current Persona**, toolbar controls provide:
  - **Rename Persona** — update the display name.
  - **Click to set user name for all messages** — retroactively assign the current persona name and avatar to existing user messages in the open chat.
  - **Persona Lore** — load the linked persona lorebook, or `Shift`/`Alt`-click (or long-press) to change the linked lorebook.
  - **Change Persona Image** — replace the avatar image.
  - **Duplicate Persona** — create a copy of the active persona.
  - **Delete Persona** — remove the active persona.

![Persona Management drawer with Alden selected as a Royal Cartographer](/images/personas/01-persona-panel.png)

## Description and Injection Position

**Persona Description** holds your character traits, appearance, or relationship context and displays a live token count. Macros such as <span v-pre>`{{user}}`</span> and <span v-pre>`{{char}}`</span> resolve inside the description.

Select where the description enters the prompt using **Position**:

| Position | Placement |
|---|---|
| **None (disabled)** | Omits the description from the outgoing prompt |
| **In Story String / Prompt Manager** | Injects at the Persona Description slot inside Story String or Prompt Manager |
| **Top of Author's Note** | Prepends to the active [Author's Note](/core/chat/authors-note) |
| **Bottom of Author's Note** | Appends to the active [Author's Note](/core/chat/authors-note) |
| **In-chat @ Depth** | Inserts into chat history at the configured **Depth** (`0` = after the latest message) and **Role** (**System**, **User**, or **Assistant**) |

## Locking Personas and Global Settings

Under **Connections**, bind the active persona at three scopes:

- **Default** — selected automatically for new chats without a chat or character binding.
- **Character** — bound to the currently open character or group.
- **Chat** — locked to the currently open chat only.

When opening a chat, Luker resolves the active persona in order: **Chat** lock → **Character** dedicated persona or connection → **Default** persona → current global persona.

Under **Global Settings**:

- **Show notifications on switching personas** — displays toast notices on manual or automatic switches.
- **Allow multiple persona connections per character** — permits binding multiple personas to one character and prompts you to choose when opening the character.
- **Auto-lock a chosen persona to the chat** — locks any manually selected persona to the active chat automatically.

## Character-Dedicated Personas and Card Export

Luker supports **Character-dedicated personas** stored directly inside character cards alongside [Card-Bound Presets](/core/presets/card-bound).

1. Open the character you want to bind (for example **Seraphina**), open **Persona Management**, and select the persona (for example **Kael**).
2. Click **Character** under **Connections**.
3. In the **Keep Global Persona?** prompt, choose:
   - **Character Only** — stores the persona inside the character card and removes it from your global persona list.
   - **Keep Global** — embeds the persona on the character card while keeping a copy in your global persona list.

When a persona is **Character Only**:

- It appears in **Persona Management** while that character is open and activates automatically when you enter that character's chat.
- Switching to another character automatically restores your previous global persona.
- Exporting the character card as PNG or JSON includes its dedicated personas; importing that card restores them immediately.
- Clicking **Character** again unbinds the dedicated persona from the card and returns it to the global persona list.

![Keep Global Persona dialog while binding Kael to character Seraphina](/images/personas/02-dedicated-persona-export.png)

In **Character Management**, open the **Persona Connections** popup on a character (such as **Seraphina**) to inspect all linked personas (such as **Alden** and **Kael**), switch between them with a click, `Shift + Click` to unlink an entry, or click **Remove All Connections**:

![Persona Connections popup in Character Management listing Alden and Kael linked to Seraphina](/images/personas/03-character-connected-personas.png)

## Persona Lorebook

Attach a dedicated World Info book to a persona via **More... → Link to Persona Lorebook** or by `Shift`/`Alt`-clicking the **Persona Lore** button. Entries in the linked lorebook become active whenever that persona is selected.

## Backup and Restore

Use the header controls in **Persona Management** to back up or migrate your global persona roster:

- **Backup** — downloads a `personas_YYYYMMDD.json` file containing global persona names, descriptions, injection positions, depths, roles, lorebook links, and the default persona choice.
- **Restore** — imports a backup JSON file and merges missing personas and descriptions into the global list while keeping existing entries unchanged. Missing avatar images receive a default avatar automatically.

Global backups cover personas stored in the global list; character-dedicated personas export and import inside their character cards.

## Related Pages

- [Character Cards](/core/characters/cards)
- [Card-Bound Presets & Personas](/core/presets/card-bound)
- [World Info Basics](/core/world-info/)
- [Author's Note](/core/chat/authors-note)

:::
